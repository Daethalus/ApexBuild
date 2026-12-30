// Workspaces' images on the workers' side (docs/runtimes.md §4): which ones a
// worker should have, where it is with them, its build logs and the git access
// for a build. What a workspace chose is `workspace-images-store.ts`.
//
// `worker_images` has at most two rows per worker and workspace: the current
// image, and until that one is ready there, the last one that was. Everything
// that asks whether a worker can run a workspace relies on that.
import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";

import type { ImageReport, WantedImage } from "@apex/protocol/dispatch";
import type { GitAccessResponse } from "@apex/protocol/git";

import { db, type Tx } from "./db/index.ts";
import {
  externalWorkers,
  repositories,
  sessions,
  users,
  type WorkerImageRow,
  workerImageLogs,
  workerImages,
  type WorkspaceImageRow,
  workspaceImages,
  workspaceMembers,
} from "./db/schema.ts";
import { canReadRepository, gitAccessInWorkspace } from "./git-store.ts";
import { signal } from "./signals.ts";
import { isDirectorRun, servesWorkspace } from "./worker-organizations.ts";
import { logTail } from "./worker-report.ts";
import { assertCurrentWorker, type WorkerCaller } from "./worker-token.ts";

type Reader = Tx | ReturnType<typeof db>;

/** The organization a worker is given to; null for a public one, like the built-in worker. */
export async function organizationOfWorker(q: Reader, workerId: string): Promise<string | null> {
  const [worker] = await q
    .select({ organizationId: externalWorkers.organizationId })
    .from(externalWorkers)
    .where(eq(externalWorkers.id, workerId));
  return worker?.organizationId ?? null;
}

/** What to pull or build; null for the default image. */
export function wantedSource(
  row: Pick<WorkspaceImageRow, "kind" | "image" | "dockerfile" | "context" | "branch">,
  repository: string | null
): WantedImage["source"] | null {
  if (row.kind === "registry" && row.image) return { kind: "registry", image: row.image };
  if (row.kind === "dockerfile" && repository) {
    return {
      kind: "dockerfile",
      repository,
      dockerfile: row.dockerfile ?? "Dockerfile",
      context: row.context ?? ".",
      branch: row.branch,
    };
  }
  return null;
}

type Current = { id: string; workspaceId: string; chosenAt: Date; source: WantedImage["source"]; fresh?: boolean };
type Values = Omit<typeof workerImages.$inferInsert, "updatedAt">;

/** The current images of the workspaces the worker serves, or of the one image `only`. */
async function currentImages(q: Reader, organizationId: string | null, only?: string): Promise<Current[]> {
  const rows = await q
    .select({ row: workspaceImages, repository: repositories.name })
    .from(workspaceImages)
    .leftJoin(repositories, eq(repositories.id, workspaceImages.repositoryId))
    .where(
      and(
        isNotNull(workspaceImages.imageId),
        only === undefined ? undefined : eq(workspaceImages.imageId, only),
        servesWorkspace(organizationId, workspaceImages.workspaceId)
      )
    );
  return rows.flatMap(({ row, repository }) => {
    const source = wantedSource(row, repository);
    return row.imageId && source
      ? [{ id: row.imageId, workspaceId: row.workspaceId, chosenAt: row.updatedAt, source, fresh: row.fresh }]
      : [];
  });
}

/**
 * What a worker's report changes in its rows, and what it should have. `report`
 * null: it said nothing about its images, so its rows stay as they are.
 */
export function planWorkerImages(
  current: Current[],
  rows: WorkerImageRow[],
  report: ImageReport[] | null
): { save: Omit<Values, "workerId">[]; drop: string[]; wanted: WantedImage[] } {
  const byWorkspace = new Map(current.map((image) => [image.workspaceId, image]));
  const byId = new Map(current.map((image) => [image.id, image]));
  const reported = report && new Map(report.map((image) => [image.id, image]));

  // Every image that counts, as it is after the report.
  const next = new Map<string, Omit<Values, "workerId">>();
  const changed = new Set<string>();
  for (const { workerId: _, updatedAt: __, ...row } of rows) {
    if (!byWorkspace.has(row.workspaceId)) continue;
    const now = reported ? reported.get(row.imageId) : row;
    if (now) next.set(row.imageId, row);
  }
  for (const image of reported?.values() ?? []) {
    const known = next.get(image.id);
    const wanted = byId.get(image.id);
    if (!known && !wanted) continue;
    const values = {
      imageId: image.id,
      workspaceId: known?.workspaceId ?? wanted!.workspaceId,
      source: known?.source ?? wanted!.source,
      chosenAt: known?.chosenAt ?? wanted!.chosenAt,
      state: image.state,
      error: image.error ?? null,
      commit: image.commit ?? null,
      sizeBytes: image.sizeBytes ?? null,
    };
    const same =
      known &&
      (["state", "error", "commit", "sizeBytes"] as const).every((name) => known[name] === values[name]);
    if (!same) changed.add(image.id);
    next.set(image.id, values);
  }

  const wanted: WantedImage[] = [];
  const keep = new Set<string>();
  for (const image of current) {
    wanted.push({ id: image.id, source: image.source, ...(image.fresh && { fresh: true }) });
    keep.add(image.id);
    if (next.get(image.id)?.state === "ready") continue;
    const previous = [...next.values()]
      .filter((row) => row.workspaceId === image.workspaceId && row.imageId !== image.id && row.state === "ready")
      .sort((a, b) => b.chosenAt.getTime() - a.chosenAt.getTime())[0];
    if (!previous) continue;
    keep.add(previous.imageId);
    wanted.push({ id: previous.imageId, source: previous.source, previous: true });
  }
  return {
    save: [...changed].filter((id) => keep.has(id)).map((id) => next.get(id)!),
    drop: rows.map((row) => row.imageId).filter((id) => !keep.has(id) || !next.has(id)),
    wanted,
  };
}

/**
 * A heartbeat's part for images: store what changed, and answer with the images
 * the worker should have. Reads only, unless something did change.
 */
export async function syncWorkerImages(
  caller: WorkerCaller,
  report: ImageReport[] | null
): Promise<WantedImage[]> {
  const { workerId } = caller;
  const plan = async (q: Reader) => {
    const current = await currentImages(q, await organizationOfWorker(q, workerId));
    const rows = await q.select().from(workerImages).where(eq(workerImages.workerId, workerId));
    return planWorkerImages(current, rows, report);
  };
  const { save, drop, wanted } = await plan(db());
  if (!save.length && !drop.length) return wanted;
  return db().transaction(async (tx) => {
    await assertCurrentWorker(tx, caller);
    // Again, now that nobody else can write: the workspace may just have chosen another.
    const { save, drop, wanted } = await plan(tx);
    if (drop.length) {
      await tx
        .delete(workerImages)
        .where(and(eq(workerImages.workerId, workerId), inArray(workerImages.imageId, drop)));
    }
    for (const values of save) {
      const { state, error, commit, sizeBytes } = values;
      const updatedAt = new Date();
      await tx
        .insert(workerImages)
        .values({ ...values, workerId, updatedAt })
        .onConflictDoUpdate({
          target: [workerImages.imageId, workerImages.workerId],
          set: { state, error, commit, sizeBytes, updatedAt },
        });
    }
    // Runs may have waited for it.
    if (save.some(({ state }) => state === "ready")) await signal(tx, { topic: "dispatch", type: "workers" });
    return wanted;
  });
}

/** The run's workspace chose an image. A director's run has the default one: it works for no single workspace. */
export const hasOwnImage: SQL<unknown> = sql`(not coalesce(${isDirectorRun}, 0) and exists (
  select 1 from workspace_images own where own.workspace_id = ${sessions.workspaceId} and own.image_id is not null
))`;

/** The newest image of the run's workspace that the worker has ready, or null. */
export const readyImageFor = (workerId: string): SQL<string | null> => sql<string | null>`(
  select ready.image_id from worker_images ready
  where ready.worker_id = ${workerId} and ready.workspace_id = ${sessions.workspaceId} and ready.state = 'ready'
  order by ready.chosen_at desc limit 1
)`;

/**
 * The worker can start the run in `runs`, joined to `sessions`. `reports`: this
 * process of the worker has said where it is; what an earlier one had ready
 * doesn't count.
 */
export const hasImageForRun = (workerId: string, reports: boolean): SQL<unknown> =>
  reports ? sql`(not ${hasOwnImage} or ${readyImageFor(workerId)} is not null)` : sql`not ${hasOwnImage}`;

/** `POST /api/worker/images/:id/log`. For an image that is no longer wanted it does nothing. */
export async function appendImageLog(caller: WorkerCaller, imageId: string, seq: number, text: string): Promise<void> {
  await db().transaction(async (tx) => {
    await assertCurrentWorker(tx, caller);
    const { workerId } = caller;
    const [image] = await currentImages(tx, await organizationOfWorker(tx, workerId), imageId);
    if (!image) return;
    // The log can be here before the heartbeat that says the build began.
    await tx
      .insert(workerImages)
      .values({
        imageId,
        workerId,
        workspaceId: image.workspaceId,
        source: image.source,
        chosenAt: image.chosenAt,
        state: "preparing",
      })
      .onConflictDoNothing();
    const key = and(eq(workerImageLogs.imageId, imageId), eq(workerImageLogs.workerId, workerId));
    const [log] = await tx.select().from(workerImageLogs).where(key);
    if (!log) {
      await tx.insert(workerImageLogs).values({ imageId, workerId, seq, text: logTail(text) });
    } else if (seq === 1 || seq > log.seq) {
      const all = seq === 1 ? text : log.text + text;
      await tx.update(workerImageLogs).set({ seq, text: logTail(all) }).where(key);
    }
  });
}

const refuse = (error: string): GitAccessResponse => ({ ok: false, error });

/**
 * `POST /api/worker/images/:id/git`: how to read the repository an image is
 * built from, on behalf of the person who saved it. The error of a refusal is
 * the build's: it says who has to do what, in at most 300 characters.
 */
export async function imageGitAccess(caller: WorkerCaller, imageId: string): Promise<GitAccessResponse> {
  const organizationId = await db().transaction(async (tx) => {
    await assertCurrentWorker(tx, caller);
    return organizationOfWorker(tx, caller.workerId);
  });
  const [found] = await db()
    .select({ row: workspaceImages, repository: repositories, name: users.name, member: workspaceMembers.role })
    .from(workspaceImages)
    .innerJoin(repositories, eq(repositories.id, workspaceImages.repositoryId))
    .leftJoin(users, eq(users.id, workspaceImages.savedBy))
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, workspaceImages.workspaceId),
        eq(workspaceMembers.userId, workspaceImages.savedBy)
      )
    )
    .where(
      and(
        eq(workspaceImages.imageId, imageId),
        eq(workspaceImages.kind, "dockerfile"),
        servesWorkspace(organizationId, workspaceImages.workspaceId)
      )
    );
  if (!found) return refuse("The workspace has chosen another image since.");
  const { row, repository } = found;
  const again = "A workspace admin who can read it has to save the image again in Workspace → Image.";
  if (!row.savedBy) return refuse(`The account that saved this image was deleted, and with it the access to ${repository.name}. ${again}`);
  const person = (found.name ?? "").trim().slice(0, 50) || "The person who saved this image";
  if (!found.member) {
    return refuse(`${person} saved this image but is no longer in the workspace, so ${repository.name} can't be read. ${again}`);
  }
  if (!(await canReadRepository(row.savedBy, repository))) {
    return refuse(`${person} saved this image but has no git access to ${repository.name} any more. ${again}`);
  }
  return gitAccessInWorkspace(row.workspaceId, row.savedBy, { repository: repository.name, access: "read" });
}

/** Forget what a worker that is removed had. */
export async function forgetWorkerImages(tx: Tx, workerId: string): Promise<void> {
  await tx.delete(workerImages).where(eq(workerImages.workerId, workerId));
}

/** Where the workers are with one image, by worker. */
export async function imageStates(q: Reader, imageId: string): Promise<Map<string, WorkerImageRow>> {
  const rows = await q.select().from(workerImages).where(eq(workerImages.imageId, imageId));
  return new Map(rows.map((row) => [row.workerId, row]));
}
