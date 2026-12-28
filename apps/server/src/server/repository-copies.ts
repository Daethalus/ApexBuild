// The copies of repositories that workers keep (docs/runtimes.md §5): which of
// them a run gets, access to read a repository for one, and which copies nobody
// needs any more.
//
// A clone that borrows from a copy is broken without it. What the clones of a
// session borrow from is in the state its last run reported of its files
// (`runs.workspace_state`), which stays when a repository is removed.
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";

import { type ClaimedRepository, MAX_CLAIMED_REPOSITORIES, MAX_SESSION_DATA_ITEMS, type SandboxIsolation, type SessionDataReport } from "@apex/protocol/dispatch";
import type { GitAccessResponse } from "@apex/protocol/git";
import type { WorkerSettings } from "@apex/protocol/worker-settings";

import { ago, db, isUuid, type Tx } from "./db/index.ts";
import { repositories, runs, sessionRepositories, sessions } from "./db/schema.ts";
import { gitAccessInWorkspace, reachableRepositories } from "./git-store.ts";
import { isActive } from "./runs.ts";
import { organizationOfWorker } from "./worker-images.ts";
import { servesWorkspace } from "./worker-organizations.ts";
import { assertCurrentWorker, type WorkerCaller } from "./worker-token.ts";

/** A repository that no session worked on for this long gets no copy, and loses it. */
const USED_MS = 30 * 24 * 60 * 60_000;

/**
 * The repositories whose copies a run gets. Only ones its person can read: a
 * copy has everything in it. With the setting off just those this session
 * works on, because its clones may borrow from copies made before.
 */
export async function copiesForRun(
  tx: Tx,
  session: { id: string; workspaceId: string | null; userId: string | null },
  settings: WorkerSettings
): Promise<ClaimedRepository[]> {
  if (settings.runtime !== "container" || !session.workspaceId) return [];
  const lastUsed = sql<number>`max(${sessionRepositories.updatedAt})`;
  const isOwn = sql<number>`max(${sessionRepositories.sessionId} = ${session.id})`;
  const used = await tx
    .select({ id: sessionRepositories.repositoryId, own: isOwn, lastUsed })
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .where(eq(repositories.workspaceId, session.workspaceId))
    .groupBy(sessionRepositories.repositoryId)
    // This session's first: without them its clones may be broken.
    .orderBy(desc(isOwn), desc(lastUsed));
  const recent = Date.now() - USED_MS;
  const wanted = used.filter(({ own, lastUsed }) => own || (settings.repositoryCopies && lastUsed > recent));
  if (!wanted.length) return [];
  const readable = new Set((await reachableRepositories(tx, session.workspaceId, session.userId)).map(({ repository }) => repository.id));
  return wanted
    .filter(({ id }) => readable.has(id))
    .slice(0, MAX_CLAIMED_REPOSITORIES)
    .map(({ id }) => ({ id, ...(settings.repositoryCopies && { update: true as const }) }));
}

/**
 * `POST /api/worker/sandboxes/:runId/repositories/:id/git`: how to read a
 * repository for the worker's copy of it, on behalf of the person of a run
 * that the worker has now. No more than the run itself may ask for.
 */
export async function copyGitAccess(caller: WorkerCaller, runId: string, repositoryId: string): Promise<GitAccessResponse> {
  await db().transaction((tx) => assertCurrentWorker(tx, caller));
  const [found] = isUuid(repositoryId)
    ? await db()
        .select({ workerId: runs.workerId, status: runs.status, workspaceId: repositories.workspaceId, userId: sessions.userId, name: repositories.name })
        .from(runs)
        .innerJoin(sessions, eq(sessions.id, runs.sessionId))
        .innerJoin(repositories, and(eq(repositories.workspaceId, sessions.workspaceId), eq(repositories.id, repositoryId)))
        .where(eq(runs.id, runId))
    : [];
  if (!found || found.workerId !== caller.workerId || !isActive(found.status)) {
    return { ok: false, error: "The run has ended, or has no such repository." };
  }
  return gitAccessInWorkspace(found.workspaceId, found.userId, { repository: found.name, access: "read" });
}

/**
 * Of the copies in a worker's report, those to delete: no session worked on the
 * repository lately (or it is gone, or the setting is off), and no session's
 * files on the worker borrow from it. In doubt a copy stays.
 */
export async function copiesToDelete(
  workerId: string,
  isolation: SandboxIsolation,
  report: SessionDataReport,
  settings: WorkerSettings
): Promise<string[]> {
  const ids = (report.copies ?? []).map(({ id }) => id);
  if (!ids.length) return [];
  const wanted = settings.repositoryCopies
    ? await db()
        .selectDistinct({ id: repositories.id })
        .from(repositories)
        .innerJoin(sessionRepositories, eq(sessionRepositories.repositoryId, repositories.id))
        .where(
          and(
            inArray(repositories.id, ids),
            gt(sessionRepositories.updatedAt, ago(USED_MS)),
            servesWorkspace(await organizationOfWorker(db(), workerId), repositories.workspaceId)
          )
        )
    : [];
  const kept = new Set(wanted.map(({ id }) => id));
  const unwanted = ids.filter((id) => !kept.has(id));
  // The rest is asked for only when there is something to delete, which is rare.
  if (!unwanted.length || report.items.length >= MAX_SESSION_DATA_ITEMS) return [];

  const files = report.items.map((item) => ({ ...item, isolation: item.isolation ?? isolation }));
  const states = await db().all<{ copies: string | null }>(sql`
    select (select r."workspace_state" ->> 'copies' from runs r
      where r.session_id = s.id and r.worker_id = ${workerId} and r.isolation is reported.value ->> 'isolation'
        and r.engine is reported.value ->> 'engine'
      order by r.created_at desc limit 1) as copies
    from json_each(${JSON.stringify(files)}) as reported
    join sessions s on s.id = reported.value ->> 'sessionId'`);
  for (const { copies } of states) {
    // The run is still going, or its runner didn't say: the files may borrow from any.
    if (copies === null) return [];
    for (const id of JSON.parse(copies) as string[]) kept.add(id);
  }
  return unwanted.filter((id) => !kept.has(id));
}
