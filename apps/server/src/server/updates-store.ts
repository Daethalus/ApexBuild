// What is stored about updates (docs/architecture.md §5.10): when busy workers
// may stop for one, and what the server has to remember between two of its processes.
import { DAY_MINUTES, type UpdateSettings } from "@apex/protocol/updates";

import { AuthError } from "./auth-store.ts";
import { db, type Tx } from "./db/index.ts";
import { serverUpdates, type UpdateState } from "./db/schema.ts";

/** 08:00 UTC: night in the Americas, morning in Europe. */
const DEFAULTS: UpdateSettings = { minute: 8 * 60 };

export type StoredUpdates = { settings: UpdateSettings; state: UpdateState };

export async function loadUpdates(q: Tx | ReturnType<typeof db>): Promise<StoredUpdates> {
  const [row] = await q.select({ settings: serverUpdates.settings, state: serverUpdates.state }).from(serverUpdates);
  return { settings: { minute: row?.settings?.minute ?? DEFAULTS.minute }, state: row?.state ?? {} };
}

/** Change what is remembered; `change` gets what is stored now. */
export async function changeUpdateState(change: (state: UpdateState) => UpdateState): Promise<UpdateState> {
  return db().transaction(async (tx) => {
    const state = change((await loadUpdates(tx)).state);
    await tx.insert(serverUpdates).values({ id: 1, state }).onConflictDoUpdate({ target: serverUpdates.id, set: { state } });
    return state;
  });
}

/** `PATCH /api/updates`. Throws an `AuthError` that says what can't be. */
export async function changeUpdateSettings(patch: unknown): Promise<void> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new AuthError("The settings must be an object.", 400);
  for (const name of Object.keys(patch)) if (!Object.hasOwn(DEFAULTS, name)) throw new AuthError(`There is no setting "${name}".`, 400);
  await db().transaction(async (tx) => {
    const settings: UpdateSettings = { ...(await loadUpdates(tx)).settings, ...patch };
    if (!Number.isInteger(settings.minute) || settings.minute < 0 || settings.minute >= DAY_MINUTES) {
      throw new AuthError("The time must be a minute of the day.", 400);
    }
    await tx.insert(serverUpdates).values({ id: 1, settings }).onConflictDoUpdate({ target: serverUpdates.id, set: { settings } });
  });
}
