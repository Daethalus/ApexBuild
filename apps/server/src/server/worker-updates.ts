// The external workers follow this server's build (docs/architecture.md §5.10).
// The server goes first, because it still serves workers of the version before,
// but not of the next one. Then one worker at a time. One without runs does it at once.
// A busy one would have to stop taking runs first, and with a new build at every push it
// would stop all day: so it goes on as always until the time of day that is set.
import { eq } from "drizzle-orm";

import type { Heartbeat } from "@apex/protocol/dispatch";
import { DAY_MINUTES, type KnownVersion, type UpdateWorker, type WorkerUpdate } from "@apex/protocol/updates";

import { currentBuild } from "./config.ts";
import { db, type Tx } from "./db/index.ts";
import { externalWorkers, workers } from "./db/schema.ts";
import { loadUpdates } from "./updates-store.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";

/** A failed update is tried again by itself after this. */
const RETRY_MS = 6 * 60 * 60_000;
/** A worker that is being replaced is offline for a moment. After this it isn't coming back by itself. */
const REPLACING_MS = 10 * 60_000;

const age = (update: WorkerUpdate, now: Date) => now.getTime() - Date.parse(update.since);

/** The last time it was `minute` of the day, in UTC. */
export function lastTime(minute: number, now: Date): Date {
  const today = new Date(now);
  today.setUTCHours(0, minute, 0, 0);
  return today <= now ? today : new Date(today.getTime() - DAY_MINUTES * 60_000);
}

/** What a worker's heartbeat makes of what was known about its update. */
function settled(known: WorkerUpdate | null, report: Pick<Heartbeat, "version" | "update">, own: string | null, now: Date): WorkerUpdate | null {
  const { version, update } = report;
  if (!own || version?.build === own) return null;
  if (update) {
    const same = known?.build === update.build && known.state === update.state && known.message === update.message;
    return same ? known : { ...update, since: now.toISOString() };
  }
  // The new build, or an older one, or another image: nothing of it counts any more.
  if (known?.build !== own) return null;
  if (known.state === "replacing") {
    return {
      build: own,
      state: "failed",
      message:
        "Its new container didn't reach this server, so the old one goes on. On its machine, the log of the container whose name ends with -updater says why.",
      since: now.toISOString(),
    };
  }
  return known.state === "failed" ? known : null;
}

const inProgress = (update: WorkerUpdate | null, own: string): boolean => update?.build === own && update.state !== "failed";

type Row = Omit<UpdateWorker, "online"> & { lastSeenAt: Date };

const isOnline = (row: Row, now: Date) => now.getTime() - row.lastSeenAt.getTime() < WORKER_LEASE_MS;

const loadRows = (q: Tx | ReturnType<typeof db>): Promise<Row[]> =>
  q
    .select({ id: workers.id, version: workers.version, update: workers.update, active: workers.active, lastSeenAt: workers.lastSeenAt })
    .from(workers)
    .innerJoin(externalWorkers, eq(externalWorkers.id, workers.id))
    .orderBy(workers.id);

/**
 * Keep what the heartbeat of an external worker says about its build, and give
 * the build it should become. Undefined: it stays what it is, for now.
 */
export async function syncWorkerUpdate(
  workerId: string,
  report: Pick<Heartbeat, "version" | "update">,
  now: Date = new Date()
): Promise<{ build: string } | undefined> {
  const own = currentBuild()?.id ?? null;
  return db().transaction(async (tx) => {
    const rows = await loadRows(tx);
    const row = rows.find(({ id }) => id === workerId);
    if (!row) return undefined;
    const version: KnownVersion | null = report.version ? { ...report.version } : null;
    if (version && own && version.build !== own) version.behindSince = row.version?.behindSince ?? now.toISOString();
    let update = settled(row.update, report, own, now);

    // From here on it can't be called back.
    let wanted = !!own && update?.build === own && update.state === "replacing";
    if (own && !wanted) {
      const { settings, state } = await loadUpdates(tx);
      const asked = state.workers?.build === own ? state.workers.at : null;
      const time = lastTime(settings.minute, now).toISOString();
      /** It has another build, can change that, and didn't just fail to. */
      const isDue = (worker: Pick<Row, "version" | "update">): boolean => {
        if (!worker.version?.updatable || worker.version.build === own) return false;
        const { update: last } = worker;
        if (last?.build !== own || last.state !== "failed") return true;
        return age(last, now) > RETRY_MS || (!!asked && asked > last.since);
      };
      /** No run has to wait for it, or it may stop taking runs. */
      const isFree = (worker: Pick<Row, "version" | "active">): boolean =>
        worker.active === 0 || !!asked || (worker.version?.behindSince ?? time) < time;

      const self = { version, update, active: row.active };
      if (isDue(self)) {
        if (inProgress(update, own)) {
          // Nobody waits for a download. A run that came during it goes on, and so do the next ones.
          wanted = update!.state === "downloading" || isFree(self);
        } else if (isFree(self)) {
          const others = rows.filter((other) => other.id !== workerId);
          const busy = others.some(
            (other) =>
              inProgress(other.update, own) &&
              (isOnline(other, now) || (other.update!.state === "replacing" && age(other.update!, now) < REPLACING_MS))
          );
          // The one with the fewest runs is done first.
          const isNext = others.every(
            (other) =>
              !isOnline(other, now) ||
              !isDue(other) ||
              !isFree(other) ||
              other.active > row.active ||
              (other.active === row.active && other.id > row.id)
          );
          wanted = !busy && isNext;
        }
      }
      // At once, so that the next heartbeat of another worker sees it.
      if (wanted && !inProgress(update, own)) update = { build: own, state: "downloading", since: now.toISOString() };
      if (!wanted && inProgress(update, own)) update = null;
    }
    if (JSON.stringify([row.version, row.update]) !== JSON.stringify([version, update])) {
      await tx.update(workers).set({ version, update }).where(eq(workers.id, workerId));
    }
    return wanted ? { build: own! } : undefined;
  });
}

export async function updateWorkers(now: Date = new Date()): Promise<UpdateWorker[]> {
  return (await loadRows(db())).map(({ lastSeenAt, ...row }) => {
    const online = isOnline({ ...row, lastSeenAt }, now);
    return { ...row, online, active: online ? row.active : 0 };
  });
}
