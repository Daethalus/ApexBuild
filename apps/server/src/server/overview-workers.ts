// The overview's workers: which there are for the caller, how busy they are,
// and the sessions they run. Unlike Server settings → Workers it is for
// everybody, so it leaves out what only admins see there, and of sessions the
// caller may not open it says only how many a worker runs.
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import type { OverviewWorker, OverviewWorkerSession } from "@apex/protocol/director";
import type { WorkerInfo } from "@apex/protocol/workers";

import { db } from "./db/index.ts";
import { ACTIVE_RUN_STATUSES, runs, sessions, workspaces } from "./db/schema.ts";
import { countedFor, readableBy } from "./session-access.ts";
import { listWorkersFor, workerInfos } from "./workers-store.ts";

/** `workspaceIds`: the workspaces the user can open. */
export async function overviewWorkers(
  userId: string,
  workspaceIds: string[],
  serverAdmin: boolean
): Promise<OverviewWorker[]> {
  const infos = await (serverAdmin ? workerInfos() : listWorkersFor(userId));
  const active = await db()
    .select({
      workerId: runs.workerId,
      startedAt: runs.startedAt,
      claimedAt: runs.claimedAt,
      createdAt: runs.createdAt,
      mayOpen: sql<number>`(${countedFor(userId, workspaceIds)}) and (${readableBy(userId)})`,
      session: { id: sessions.id, title: sessions.title, kind: sessions.kind },
      workspace: { id: workspaces.id, name: workspaces.name, slug: workspaces.slug },
    })
    .from(runs)
    .innerJoin(sessions, eq(sessions.id, runs.sessionId))
    .leftJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .where(
      and(
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        inArray(runs.workerId, infos.map((worker) => worker.id))
      )
    )
    .orderBy(sql`coalesce(${runs.startedAt}, ${runs.claimedAt}, ${runs.createdAt})`, asc(runs.id));

  return infos.map((info) => {
    const held = active.filter((run) => run.workerId === info.id);
    const open = held.filter((run) => run.mayOpen);
    return {
      ...shown(info),
      sessions: open.map(({ session: { id, title, kind }, workspace, startedAt, claimedAt, createdAt }): OverviewWorkerSession => ({
        id,
        title,
        // Where a director session is anchored is nobody's business (§11.4).
        workspace: kind === "director" ? null : workspace,
        status: startedAt ? "running" : "starting",
        since: (startedAt ?? claimedAt ?? createdAt).toISOString(),
      })),
      otherRuns: held.length - open.length,
    };
  });
}

/** What of a worker everybody may see: not its images, limits or what is installed on its machine. */
function shown(info: WorkerInfo): Omit<OverviewWorker, "sessions" | "otherRuns"> {
  const { id, organization, builtIn, online, slots, active, lastSeenAt, status, load, sessionData } = info;
  const { enabled, slots: allowed, runtime, fullAccess, engine, sandbox, gpu } = info.settings;
  return {
    id,
    organization,
    builtIn,
    online,
    slots,
    active,
    lastSeenAt,
    status,
    load,
    ...(sessionData !== undefined && { sessionData }),
    settings: { enabled, slots: allowed, runtime, fullAccess, engine, sandbox, gpu },
  };
}
