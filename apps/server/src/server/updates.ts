// Updates of this server (docs/architecture.md §5.10): looks for a newer build,
// copies the database, and asks whatever runs the server, e.g. Coolify, to pull
// the newest image and start it again. That ends this process, so what is under
// way is stored, and the next one finds out how it went. The workers follow by
// themselves (`worker-updates.ts`).
import { type Build, isNewer, type ServerUpdate, type Updates } from "@apex/protocol/updates";

import { AuthError } from "./auth-store.ts";
import { currentBuild } from "./config.ts";
import { copyDatabase } from "./database-copy.ts";
import { db } from "./db/index.ts";
import { notifyServerAdminsInTx } from "./inbox-produce.ts";
import { newestBuild } from "./registry.ts";
import { changeUpdateState, loadUpdates, restartToken } from "./updates-store.ts";
import { stillFollowing, updateWorkers, workersFollow } from "./worker-updates.ts";

const TICK_MS = 60_000;
/** The daily update starts this long after its time at the latest, e.g. when the server was off. */
const WINDOW_MS = 3 * 60 * 60_000;
/** After a failed look for a newer build. */
const RETRY_MS = 10 * 60_000;
/** Downloading the image, stopping this process and starting the next one. */
const RESTART_MS = 20 * 60_000;
const REQUEST_MS = 60_000;
/** Then the admins hear that a worker still waits for its runs. */
const LONG_WAIT_MS = 3 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_ERROR = 500;

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR);

export async function getUpdates(): Promise<Updates> {
  const current = currentBuild();
  const [stored, workers] = await Promise.all([loadUpdates(db()), updateWorkers()]);
  const { settings, state, restartTokenHint } = stored;
  return {
    current,
    newest: state.newest ?? null,
    checkedAt: state.checkedAt ?? null,
    checkError: state.checkError ?? null,
    settings: { ...settings, restartTokenHint },
    // Coolify sets it in every container it runs.
    coolifyResource: process.env.COOLIFY_RESOURCE_UUID?.trim() || null,
    server: state.server ?? null,
    workers,
    workersFollow: !!current && workersFollow(stored, current.id),
  };
}

/** Ask the registry for the newest build. A failure is stored, not thrown. */
export async function checkForUpdate(): Promise<{ newest: Build | null; error: string | null }> {
  let newest: Build | null = null;
  let error: string | null = null;
  try {
    newest = await newestBuild();
  } catch (err) {
    error = messageOf(err);
  }
  const checkedAt = new Date().toISOString();
  // What was found before a failure stays.
  await changeUpdateState((state) => ({ ...state, checkedAt, checkError: error, ...(error === null && { newest }) }));
  return { newest, error };
}

const changeServer = (change: Partial<ServerUpdate>) =>
  changeUpdateState((state) => ({ ...state, ...(state.server && { server: { ...state.server, ...change } }) }));

/** The update is over, and the admins hear of a failure. */
async function failServer(error: string): Promise<void> {
  console.error(`[updates] The update failed: ${error}`);
  const { server } = await changeServer({ state: "failed", error: error.slice(0, MAX_ERROR), finishedAt: new Date().toISOString() });
  await db().transaction((tx) =>
    notifyServerAdminsInTx(tx, {
      title: "Updating ApexBuild failed",
      body: `${error}\n\nThis server still is the build ${server?.from}. Server settings → Updates has more.`,
    })
  );
}

/** Until the state says that an update is under way, and while this process works on it. */
let running = false;
let work: Promise<void> = Promise.resolve();

/** For tests: resolves when this process does nothing for an update any more. */
export const updateWork = (): Promise<void> => work;

/**
 * Update this server to the newest build. Resolves once the restart was asked
 * for: this process ends soon after. Throws an `AuthError` when there is nothing to
 * do or it can't; what fails later is stored.
 */
export async function startServerUpdate(): Promise<void> {
  const current = currentBuild();
  if (!current) throw new AuthError("This server wasn't started from a published image, so it can't update itself.", 409);
  if (running) throw new AuthError("An update is under way.", 409);
  running = true;
  try {
    const { settings, state } = await loadUpdates(db());
    if (!settings.restartUrl) throw new AuthError("Say how this server is restarted first.", 409);
    if (state.server?.state === "copying" || state.server?.state === "restarting") throw new AuthError("An update is under way.", 409);
    const { newest, error } = await checkForUpdate();
    if (error) throw new AuthError(`Couldn't look for a newer version. ${error}`, 502);
    if (!newest || !isNewer(newest, current)) throw new AuthError("This is the newest version.", 409);
    const server: ServerUpdate = {
      build: newest.id,
      from: current.id,
      state: "copying",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      copy: null,
    };
    await changeUpdateState((known) => ({ ...known, server }));
    console.log(`[updates] Updating from ${current.id} to ${newest.id}.`);
  } catch (err) {
    running = false;
    throw err;
  }
  work = restart().finally(() => {
    running = false;
  });
}

async function restart(): Promise<void> {
  try {
    const copy = await copyDatabase(currentBuild()!.id);
    // Before the request: this process may end while it waits for the answer.
    await changeServer({ state: "restarting", copy });
    console.log(`[updates] The database was copied to ${copy}. Asking for the restart.`);
    const { settings } = await loadUpdates(db());
    const token = await restartToken();
    const response = await fetch(settings.restartUrl!, {
      method: "POST",
      headers: { Accept: "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
      // A redirect would turn the POST into a GET, and might take the token elsewhere.
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) {
      const said = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
      throw new Error(`${new URL(settings.restartUrl!).host} answered ${response.status} to the request for a restart${said ? `: ${said}` : "."}`);
    }
  } catch (err) {
    // From the moment it is stored as failed, it can be tried again.
    running = false;
    const cause = (err as { cause?: { message?: string } }).cause?.message;
    await failServer(cause && messageOf(err) === "fetch failed" ? `The request for a restart failed: ${cause}` : messageOf(err)).catch((error) =>
      console.error("[updates] Storing the failure failed:", error)
    );
  }
}

/** At the start: how did the update go that ended the process before? */
export async function settleServerUpdate(): Promise<void> {
  const current = currentBuild();
  const { server } = (await loadUpdates(db())).state;
  if (!server || server.state === "done" || server.state === "failed") return;
  if (current?.id === server.build) {
    console.log(`[updates] Updated from ${server.from} to ${server.build}.`);
    await changeServer({ state: "done", finishedAt: new Date().toISOString() });
  } else if (server.state === "copying") {
    await failServer("The server was stopped while it copied the database.");
  } else if (current && current.id !== server.from) {
    // An even newer one was published meanwhile.
    await changeServer({ state: "done", build: current.id, finishedAt: new Date().toISOString() });
  } else {
    await failServer(
      "The server was started again, but with the same image. Its image has to be ghcr.io/daethalus/apexbuild:latest, " +
        "without a fixed version, and the restart has to pull it."
    );
  }
}

/** Have the workers take this server's build, also those where that failed. */
export async function startWorkerUpdates(): Promise<void> {
  const current = currentBuild();
  if (!current) throw new AuthError("This server wasn't started from a published image, so its workers can't follow it.", 409);
  await changeUpdateState((state) => ({ ...state, workers: { build: current.id, at: new Date().toISOString() } }));
}

/** The last time it was `minute` of the day, in UTC. */
export function lastDue(minute: number, now: Date): Date {
  const today = new Date(now);
  today.setUTCHours(0, minute, 0, 0);
  return today <= now ? today : new Date(today.getTime() - DAY_MS);
}

let retryAt = 0;

/** What is due now. Every minute, and in tests. */
export async function updateTick(now: Date = new Date()): Promise<void> {
  const current = currentBuild();
  if (!current) return;
  const { settings, state } = await loadUpdates(db());
  if (state.server?.state === "restarting" && now.getTime() - Date.parse(state.server.startedAt) > RESTART_MS && !running) {
    await failServer("The restart was accepted, but this server is still the old one.");
  }
  const workers = await updateWorkers(now);
  await tellAboutWorkers(workers, now);

  if (!settings.automatic || !settings.restartUrl || running || state.server?.state === "restarting") return;
  const due = lastDue(settings.minute, now);
  if (state.doneUntil && Date.parse(state.doneUntil) >= due.getTime()) return;
  if (now.getTime() - due.getTime() > WINDOW_MS || now.getTime() < retryAt) return;
  // A worker may be one protocol version behind, not two.
  if (stillFollowing(workers, current.id).length) return;
  try {
    await startServerUpdate();
  } catch (err) {
    if (!(err instanceof AuthError)) throw err;
    if (err.status === 502) {
      retryAt = now.getTime() + RETRY_MS;
      return;
    }
  }
  retryAt = 0;
  await changeUpdateState((known) => ({ ...known, doneUntil: due.toISOString() }));
}

/** Once for each worker and build: it can't follow, or waits for hours. */
async function tellAboutWorkers(workers: Updates["workers"], now: Date): Promise<void> {
  const news = workers.flatMap(({ id, active, update }) => {
    if (!update) return [];
    const key = `${id} ${update.build} ${update.state}`;
    if (update.state === "failed") {
      return [{ key, title: `Updating the worker ${id} failed`, body: `${update.message ?? "It didn't say why."}\n\nIt goes on with the version it has.` }];
    }
    if (update.state === "waiting" && now.getTime() - Date.parse(update.since) > LONG_WAIT_MS) {
      const runs = active === 1 ? "1 run" : `${active} runs`;
      return [{ key, title: `The worker ${id} waits to update`, body: `It has taken no new runs for 3 hours and still works on ${runs}. It updates when they are over. To make it sooner, stop them.` }];
    }
    return [];
  });
  const told = (await loadUpdates(db())).state.told ?? [];
  // Of workers and builds that are over, nothing has to be remembered.
  const kept = told.filter((key) => workers.some(({ id, update }) => update && key.startsWith(`${id} ${update.build} `)));
  const fresh = news.filter(({ key }) => !kept.includes(key));
  if (!fresh.length && kept.length === told.length) return;
  await db().transaction(async (tx) => {
    for (const { title, body } of fresh) await notifyServerAdminsInTx(tx, { title, body: `${body} Server settings → Updates has more.` });
  });
  await changeUpdateState((state) => ({ ...state, told: [...kept, ...fresh.map(({ key }) => key)] }));
}

let timer: NodeJS.Timeout | undefined;

export function startUpdates(): void {
  if (timer || !currentBuild()) return;
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    await updateTick()
      .catch((err) => console.error("[updates] Failed; trying again in a minute:", err))
      .finally(() => {
        ticking = false;
      });
  };
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
}

export function stopUpdates(): void {
  clearInterval(timer);
  timer = undefined;
}
