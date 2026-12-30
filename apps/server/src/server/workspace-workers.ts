// The workers a workspace's managers can give a subagent to: `list_workers`,
// and the `worker` of `spawn_subagents` and `retry_subagent`. A subagent with a
// chosen worker runs only there (`servesRun`), so a choice that can't work is
// refused here, while its manager can still make another.
//
// Unlike the overview it is one workspace's, and says what fits on a worker:
// the limits per run and the name of its GPU. What else only admins see, such as
// images and what is installed on the machine, it leaves out too.
import { and, eq, inArray, sql } from "drizzle-orm";

import type { WorkerListing, WorkspaceWorkerList } from "@apex/protocol/tools";
import { SANDBOX_DEFAULT_CPUS, SANDBOX_DEFAULT_MEMORY_MIB, type WorkerSettings } from "@apex/protocol/worker-settings";

import { isLocalMode } from "./config.ts";
import type { db, Tx } from "./db/index.ts";
import {
  ACTIVE_RUN_STATUSES,
  externalWorkers,
  runs,
  sessions,
  type WorkerImageRow,
  workerImages,
  type WorkerRow,
  workers,
  workerSettings,
  workspaceImages,
} from "./db/schema.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";
import { joinedWorker, servesWorkspace } from "./worker-organizations.ts";
import { readinessOf, type StoredSettings, toSettings } from "./worker-settings-store.ts";
import { BUILT_IN_WORKER } from "./worker-token.ts";

type Reader = Tx | ReturnType<typeof db>;

/**
 * Whether the workspace's runs can start on a worker: `now`, once it has a free
 * slot; `later`, when it is done with something it is at; or `no`, until
 * somebody does something about it.
 */
type Fitness = { starts: "now" } | { starts: "later" | "no"; why: string };

type Candidate = {
  row: WorkerRow;
  settings: StoredSettings;
  fitness: Fitness;
  /** Runs it holds, of every workspace. */
  running: number;
  runningHere: number;
};

const sentence = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
const because = (what: string, why: string | null | undefined) => (why ? `${what}: ${sentence(why)}` : `${what}.`);

/** `own`: the workspace's image and where this worker is with it. Null: it uses the default one. */
function fitnessOf(
  row: WorkerRow,
  settings: StoredSettings,
  own: { id: string; onWorker: WorkerImageRow[] } | null
): Fitness {
  if (Date.now() - row.lastSeenAt.getTime() >= WORKER_LEASE_MS) return { starts: "no", why: "It is offline." };
  const readiness = readinessOf(settings, row.status);
  if (readiness.state === "off") return { starts: "no", why: "It is turned off." };
  if (readiness.state === "problem") return { starts: "no", why: because("It has a problem", readiness.message) };
  // The same conditions as a claim's (`dispatch.ts`).
  if (own && (settings.value.runtime !== "container" || !row.status)) {
    return { starts: "no", why: "This workspace has its own image, and this worker doesn't run agents in containers." };
  }
  if (readiness.state === "preparing") return { starts: "later", why: because("It is getting ready", readiness.message) };
  if (own && !own.onWorker.some((image) => image.state === "ready")) {
    const current = own.onWorker.find((image) => image.imageId === own.id);
    return current?.state === "failed"
      ? { starts: "no", why: because("It couldn't make this workspace's image", current.error) }
      : { starts: "later", why: "It is still making this workspace's image." };
  }
  return { starts: "now" };
}

/** The workers that take the workspace's runs, in the order they go for them. */
async function candidates(q: Reader, workspaceId: string): Promise<Candidate[]> {
  const rows = await q
    .select({ row: workers, settings: workerSettings })
    .from(workers)
    .leftJoin(externalWorkers, eq(externalWorkers.id, workers.id))
    .leftJoin(workerSettings, eq(workerSettings.workerId, workers.id))
    // `local` mode has one worker, also when the data directory was a server's before.
    .where(and(isLocalMode() ? eq(workers.id, BUILT_IN_WORKER) : undefined, servesWorkspace(joinedWorker, workspaceId)));
  const [own] = await q
    .select({ id: workspaceImages.imageId })
    .from(workspaceImages)
    .where(eq(workspaceImages.workspaceId, workspaceId));
  const imageId = own?.id;
  const images = imageId ? await q.select().from(workerImages).where(eq(workerImages.workspaceId, workspaceId)) : [];
  const held = await q
    .select({
      workerId: runs.workerId,
      all: sql<number>`count(*)`,
      here: sql<number>`coalesce(sum(${sessions.workspaceId} = ${workspaceId}), 0)`,
    })
    .from(runs)
    .innerJoin(sessions, eq(sessions.id, runs.sessionId))
    .where(
      and(
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        inArray(runs.workerId, rows.map(({ row }) => row.id))
      )
    )
    .groupBy(runs.workerId);
  return rows
    .map(({ row, settings: stored }) => {
      const settings = toSettings(stored);
      const onWorker = images.filter((image) => image.workerId === row.id);
      const holds = held.find((worker) => worker.workerId === row.id);
      return {
        row,
        settings,
        fitness: fitnessOf(row, settings, imageId ? { id: imageId, onWorker } : null),
        running: holds?.all ?? 0,
        runningHere: holds?.here ?? 0,
      };
    })
    .sort((a, b) => b.settings.value.priority - a.settings.value.priority || a.row.id.localeCompare(b.row.id));
}

const freeSlots = ({ row, running }: Candidate) => Math.max(0, row.slots - running);

const gib = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;

function runsIn({ runtime, sandbox, fullAccess }: WorkerSettings): WorkerListing["runsIn"] {
  if (runtime === "container") return sandbox ? "vm" : "container";
  return fullAccess ? "machine" : "machine-restricted";
}

/** Whether a subagent there can use a GPU, and what is known about it. */
function gpuOf({ capabilities, load }: WorkerRow, settings: WorkerSettings, online: boolean): WorkerListing["gpu"] {
  const found = capabilities?.gpu.available === true;
  const usedPercent = online ? load?.gpuPercents : undefined;
  // In containers it is a setting. Directly on the machine only the full access reaches its devices.
  const usable = settings.runtime === "container" ? settings.gpu : settings.fullAccess && (found || !!usedPercent);
  return {
    usable,
    ...(found && capabilities.gpu.detail && { name: capabilities.gpu.detail }),
    ...(usedPercent && { usedPercent }),
    ...(!usable && (found || usedPercent) && { note: "The machine has a GPU, but this worker's settings don't give it to agents." }),
  };
}

function toListing(candidate: Candidate, ownWorkerId: string | null): WorkerListing {
  const { row, settings, fitness, running, runningHere } = candidate;
  const { value } = settings;
  const online = Date.now() - row.lastSeenAt.getTime() < WORKER_LEASE_MS;
  const { cpuPercent, memory } = (online && row.load) || {};
  // A sandbox's size is fixed when it starts, so without a limit it has these.
  const cpus = value.cpus ?? (value.sandbox ? SANDBOX_DEFAULT_CPUS : null);
  const memoryMib = value.memoryMib ?? (value.sandbox ? SANDBOX_DEFAULT_MEMORY_MIB : null);
  return {
    name: row.id,
    available: fitness.starts === "now",
    ...(fitness.starts !== "now" && { why: fitness.why }),
    ...(row.id === ownWorkerId && { runsYou: true }),
    priority: value.priority,
    sessions: { running, inThisWorkspace: runningHere, max: row.slots, free: freeSlots(candidate) },
    runsIn: runsIn(value),
    ...(row.capabilities && { system: `${row.capabilities.platform} ${row.capabilities.arch}` }),
    gpu: gpuOf(row, value, online),
    memory: {
      ...(memory && { totalGb: gib(memory.totalBytes), freeGb: gib(memory.totalBytes - memory.usedBytes) }),
      perSessionGb: memoryMib === null ? null : gib(memoryMib * 1024 ** 2),
    },
    cpu: { ...(cpuPercent !== undefined && { usedPercent: Math.round(cpuPercent) }), perSession: cpus },
  };
}

/** `list_workers`. `ownWorkerId`: the worker that runs the caller. */
export async function listWorkersForManager(
  q: Reader,
  workspaceId: string,
  ownWorkerId: string | null
): Promise<WorkspaceWorkerList> {
  const [count] = await q
    .select({
      running: sql<number>`coalesce(sum(${runs.workerId} is not null), 0)`,
      waiting: sql<number>`coalesce(sum(${runs.workerId} is null), 0)`,
    })
    .from(runs)
    .innerJoin(sessions, eq(sessions.id, runs.sessionId))
    .where(and(inArray(runs.status, [...ACTIVE_RUN_STATUSES]), eq(sessions.workspaceId, workspaceId)));
  return {
    workspace: { sessionsRunning: count?.running ?? 0, sessionsWaiting: count?.waiting ?? 0 },
    workers: (await candidates(q, workspaceId)).map((candidate) => toListing(candidate, ownWorkerId)),
  };
}

/** What `worker` says for "whichever ApexBuild chooses". A worker of that name can't be chosen. */
const ANY = "any";

export type WorkerChoice =
  | {
      ok: true;
      /** Null: any. */
      worker: string | null;
      /** Why the run will wait there before it starts. */
      waits?: string;
    }
  | { ok: false; error: string };

/**
 * The workers that a manager chose by name, one answer per entry. Undefined and
 * "any": no choice. They are for subagents started together, so each counts for
 * the slots the next one finds.
 */
export async function chooseWorkers(
  q: Reader,
  workspaceId: string,
  names: (string | undefined)[]
): Promise<WorkerChoice[]> {
  const wanted = names.map((name) => name?.trim().toLowerCase() || ANY);
  if (wanted.every((name) => name === ANY)) return names.map(() => ({ ok: true, worker: null }));
  const all = await candidates(q, workspaceId);
  const taken = new Map<string, number>();
  return wanted.map((name, i): WorkerChoice => {
    if (name === ANY) return { ok: true, worker: null };
    const found = all.find(({ row }) => row.id.toLowerCase() === name);
    const others = all.filter((other) => other !== found && other.fitness.starts !== "no").map(({ row }) => row.id);
    const instead = others.length
      ? `Choose another (${others.join(", ")}), or "${ANY}" to let ApexBuild choose.`
      : `There is no other that can now. With "${ANY}" it waits for the first one that does.`;
    if (!found) return { ok: false, error: `This workspace has no worker "${names[i]!.trim()}". ${instead}` };
    const { row, fitness } = found;
    if (fitness.starts === "no") return { ok: false, error: `The worker "${row.id}" can't take a subagent. ${fitness.why} ${instead}` };
    const before = taken.get(row.id) ?? 0;
    taken.set(row.id, before + 1);
    const waits =
      fitness.starts === "later"
        ? fitness.why
        : before >= freeSlots(found)
          ? `${row.slots === 1 ? "Its only slot is" : `All its ${row.slots} slots are`} in use, so it waits for a free one.`
          : undefined;
    return { ok: true, worker: row.id, ...(waits && { waits }) };
  });
}
