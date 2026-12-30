// Updates (docs/architecture.md §5.10). Whatever runs this server, e.g. Coolify,
// starts it as a new build; that isn't this module's work. The external workers then
// follow by themselves (`worker-updates.ts`). This is what the app shows of it, and
// tells the server admins when something is wrong.
import type { Updates } from "@apex/protocol/updates";

import { AuthError } from "./auth-store.ts";
import { currentBuild } from "./config.ts";
import { db } from "./db/index.ts";
import { notifyServerAdminsInTx } from "./inbox-produce.ts";
import { changeUpdateState, loadUpdates } from "./updates-store.ts";
import { updateWorkers } from "./worker-updates.ts";

const TICK_MS = 60_000;
/** Then the admins hear that a worker still waits for its runs. */
const LONG_WAIT_MS = 3 * 60 * 60_000;

export async function getUpdates(): Promise<Updates> {
  const [{ settings }, workers] = await Promise.all([loadUpdates(db()), updateWorkers()]);
  return { current: currentBuild(), settings, workers };
}

/** Have the workers take this server's build now: busy ones stop for it, and one where it failed tries again. */
export async function startWorkerUpdates(): Promise<void> {
  const current = currentBuild();
  if (!current) throw new AuthError("This server wasn't started from a published image, so its workers can't follow it.", 409);
  await changeUpdateState((state) => ({ ...state, workers: { build: current.id, at: new Date().toISOString() } }));
}

/** Tell the admins, once for each worker and build, that it can't follow or has waited for hours. */
export async function tellAboutWorkers(now: Date = new Date()): Promise<void> {
  const workers = await updateWorkers(now);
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
  let busy = false;
  timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void tellAboutWorkers()
      .catch((err) => console.error("[updates] Failed; trying again in a minute:", err))
      .finally(() => {
        busy = false;
      });
  }, TICK_MS);
  timer.unref();
}

export function stopUpdates(): void {
  clearInterval(timer);
  timer = undefined;
}
