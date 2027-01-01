// Why a run that no worker has claimed still waits, in words for its session.
// Never a reason to fail it. Asks the same conditions as a claim
// (`dispatch.ts`), so the two can't disagree.
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";

import { isLocalMode } from "./config.ts";
import { ago, type Tx } from "./db/index.ts";
import {
  externalWorkers,
  type RunRow,
  runs,
  sessions,
  subagents,
  type WorkerImageRow,
  workerImages,
  workers,
  workerSettings,
  workspaceImages,
  workspaces,
} from "./db/schema.ts";
import { hasOwnImage } from "./worker-images.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";
import { directorNeedsPublicWorker, joinedWorker, servesRun } from "./worker-organizations.ts";
import { readinessOf, toSettings, type WorkerReadiness } from "./worker-settings-store.ts";
import { BUILT_IN_WORKER } from "./worker-token.ts";

/** A message from a worker as part of a sentence: no full stop, and none added after a "?" or "!". */
const clause = (message: string) => message.trim().replace(/[.\s]+$/, "");
const sentence = (message: string) => (/[!?…]$/.test(clause(message)) ? clause(message) : `${clause(message)}.`);

/** Where to change how agents run, for whoever reads the notice: only some may. */
const settingsHint = () =>
  isLocalMode()
    ? "You can change how agents run in Settings → This computer."
    : "A server admin can change how agents run in Server settings → Workers.";

/** Why none of the workers that serve the run takes any, from the one closest to it. */
function notReady(all: WorkerReadiness[]): string {
  const one = all.length === 1;
  const find = (state: WorkerReadiness["state"]) => all.find((worker) => worker.state === state);
  const preparing = find("preparing");
  if (preparing && "message" in preparing) {
    const what = preparing.message ? `: ${sentence(preparing.message)}` : ".";
    return `${one ? "The worker" : "A worker"} is getting ready${what} This run is queued and starts when that is done.`;
  }
  const problem = find("problem");
  if (problem && "message" in problem) {
    const what = problem.message ? `: ${sentence(problem.message)}` : ".";
    return `${one ? "The worker" : "A worker"} has a problem and takes no runs${what} This run is queued and starts as soon as that is solved. ${settingsHint()}`;
  }
  if (isLocalMode()) return "Running agents is turned off. This run is queued and starts as soon as you turn it on in Settings → This computer.";
  return `${one ? "The worker is" : "All workers are"} turned off. This run is queued and starts as soon as a server admin turns one on in Server settings → Workers.`;
}

/** Why no worker has the workspace's image, when every one of `states` was asked for it. */
function noImage(kind: string, states: (WorkerImageRow | undefined)[]): string {
  const built = kind === "dockerfile";
  const starts = "This run is queued and starts when that is done.";
  if (states.some((image) => image?.state === "preparing")) {
    return `The workspace's image is being ${built ? "built" : "pulled"}. ${starts}`;
  }
  const failed = states.find((image) => image?.state === "failed");
  if (failed && states.every((image) => image?.state === "failed")) {
    const why = failed.error ? `: ${sentence(failed.error)}` : ".";
    return `The workspace's image couldn't be ${built ? "built" : "pulled"}${why} This run is queued and starts once the image is ready. A workspace admin can change or rebuild it in Workspace → Image.`;
  }
  return `The workspace's image is waiting to be ${built ? "built" : "pulled"}. ${starts}`;
}

/** The only workers the run's workspace lets take its work, or null when it didn't choose. A director's run is no single workspace's. */
async function chosenWorkers(tx: Tx, run: RunRow): Promise<string[] | null> {
  if (run.assignment.role === "director") return null;
  const [row] = await tx
    .select({ workers: workspaces.workers })
    .from(sessions)
    .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .where(eq(sessions.id, run.sessionId));
  return row?.workers ?? null;
}

const nameOf = (id: string) => (id === BUILT_IN_WORKER ? "the built-in worker" : `"${id}"`);

/** The only worker the run's manager lets take it, or null: it is no subagent's, or any may. */
async function placeOf(tx: Tx, run: RunRow): Promise<string | null> {
  if (isLocalMode()) return null;
  const [row] = await tx.select({ worker: subagents.worker }).from(subagents).where(eq(subagents.sessionId, run.sessionId));
  return row?.worker ?? null;
}

/** None of them is online, or there any more for the workspace. */
function chosenAway(chosen: string[]): string {
  const names = chosen.map(nameOf);
  const one = names.length === 1;
  const which = one
    ? `${names[0]}, which isn't available`
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}, and none of them is available`;
  return `This workspace runs only on ${which}. This run is queued and starts as soon as ${one ? "it" : "one"} is. A workspace admin can choose other workers in Workspace → General.`;
}

export async function queueNotice(tx: Tx, run: RunRow, userId: string | null): Promise<string> {
  const everyone = await tx
    .select({
      id: workers.id,
      slots: workers.slots,
      active: workers.active,
      status: workers.status,
      settings: workerSettings,
      organizationId: externalWorkers.organizationId,
      serves: sql<number>`${servesRun(joinedWorker)}`,
    })
    .from(workers)
    .leftJoin(externalWorkers, eq(externalWorkers.id, workers.id))
    .leftJoin(workerSettings, eq(workerSettings.workerId, workers.id))
    .innerJoin(runs, eq(runs.id, run.id))
    .innerJoin(sessions, eq(sessions.id, runs.sessionId))
    .where(gt(workers.lastSeenAt, ago(WORKER_LEASE_MS)))
    .orderBy(workers.id);
  if (!everyone.length) return "No worker is running. This run is queued and starts as soon as one is up.";
  // A worker given to an organization takes only its runs, and a workspace can choose its workers (§5.7).
  const online = everyone
    .filter((worker) => worker.serves)
    .map((worker) => {
      const settings = toSettings(worker.settings);
      return { ...worker, runtime: settings.value.runtime, readiness: readinessOf(settings, worker.status) };
    });
  const place = await placeOf(tx, run);
  if (!online.length) {
    if (place) {
      return `The manager chose ${nameOf(place)} for this subagent, which isn't available. This run is queued and starts as soon as it is. To run it elsewhere, stop it and ask the manager to start it on another worker.`;
    }
    const chosen = await chosenWorkers(tx, run);
    if (chosen) return chosenAway(chosen);
    return run.assignment.role === "director" && userId && (await directorNeedsPublicWorker(tx, userId))
      ? "Your director works across more than one organization, so only a public worker can run it, and none is online. This run is queued and starts as soon as one connects."
      : "The workers online belong to other organizations. This run is queued and starts as soon as one of yours, or a public one, connects.";
  }
  let able = online.filter((worker) => worker.readiness.state === "ready");
  if (!able.length) return notReady(online.map((worker) => worker.readiness));

  const [own] = await tx
    .select({ workspaceId: workspaceImages.workspaceId, id: workspaceImages.imageId, kind: workspaceImages.kind })
    .from(runs)
    .innerJoin(sessions, eq(sessions.id, runs.sessionId))
    .innerJoin(workspaceImages, eq(workspaceImages.workspaceId, sessions.workspaceId))
    .where(and(eq(runs.id, run.id), hasOwnImage));
  if (own) {
    // The local runtime has no images, and a worker that never says where it is reports none.
    const withImages = able.filter((worker) => worker.runtime === "container" && worker.status);
    if (!withImages.length) {
      const turnedOff = online.find((worker) => worker.runtime === "container" && worker.readiness.state !== "ready");
      if (turnedOff) return notReady([turnedOff.readiness]);
      return "This workspace has its own image, and no worker online runs agents in containers. This run is queued and starts as soon as one does. A server admin can change that in Server settings → Workers.";
    }
    const images = await tx.select().from(workerImages).where(eq(workerImages.workspaceId, own.workspaceId));
    able = withImages.filter((worker) => images.some((image) => image.workerId === worker.id && image.state === "ready"));
    if (!able.length) {
      return noImage(
        own.kind,
        withImages.map((worker) => images.find((image) => image.workerId === worker.id && image.imageId === own.id))
      );
    }
  }

  const [{ ahead } = { ahead: 0 }] = await tx
    .select({ ahead: sql<number>`count(*)` })
    .from(runs)
    .innerJoin(sessions, eq(sessions.id, runs.sessionId))
    .where(
      and(
        eq(runs.status, "queued"),
        isNull(runs.workerId),
        eq(runs.cancelRequested, false),
        lt(runs.createdAt, run.createdAt),
        // Only what waits for the same workers is ahead of it.
        or(...able.map(({ id, organizationId }) => servesRun({ id, organizationId })))
      )
    );
  const slots = able.reduce((sum, worker) => sum + worker.slots, 0);
  const active = able.reduce((sum, worker) => sum + worker.active, 0);
  const queue = ahead ? `, ${ahead} ${ahead === 1 ? "run is" : "runs are"} ahead of it` : "";
  if (active >= slots) {
    const which = place ? `${slots === 1 ? "slot" : "slots"} of ${nameOf(place)}, which the manager chose for this subagent,` : `worker ${slots === 1 ? "slot" : "slots"}`;
    return `All ${slots} ${which} ${slots === 1 ? "is" : "are"} in use${queue}. This run is queued and starts as soon as one frees up.`;
  }
  return ahead
    ? `Waiting for a free worker slot: ${ahead} ${ahead === 1 ? "run is" : "runs are"} ahead of it.`
    : "Waiting for a worker to pick it up.";
}
