// What is stored about updates (docs/architecture.md §5.10): the settings of
// Server settings → Updates, and how far the last update came. The row outlives
// the server's process, which an update ends.
import { DAY_MINUTES, type UpdateSettings } from "@apex/protocol/updates";

import { AuthError } from "./auth-store.ts";
import { db, type Tx } from "./db/index.ts";
import { serverUpdates, type UpdateState } from "./db/schema.ts";
import { decryptSecret, encryptSecret, tokenHint } from "./secrets.ts";

const DEFAULTS: UpdateSettings = { automatic: false, minute: 3 * 60, restartUrl: null };
const MAX_URL_CHARS = 2_000;
const MAX_TOKEN_CHARS = 4_000;
const TOKEN_CONTEXT = "server_updates:restart_token";

export type StoredUpdates = { settings: UpdateSettings; state: UpdateState; restartTokenHint: string | null };

export async function loadUpdates(q: Tx | ReturnType<typeof db>): Promise<StoredUpdates> {
  const [row] = await q
    .select({ settings: serverUpdates.settings, state: serverUpdates.state, restartTokenHint: serverUpdates.restartTokenHint })
    .from(serverUpdates);
  return { settings: { ...DEFAULTS, ...row?.settings }, state: row?.state ?? {}, restartTokenHint: row?.restartTokenHint ?? null };
}

/** Only for the request that uses it. */
export async function restartToken(): Promise<string | null> {
  const [row] = await db().select({ value: serverUpdates.restartTokenCiphertext }).from(serverUpdates);
  return row?.value ? decryptSecret(row.value, TOKEN_CONTEXT) : null;
}

/** Change what is known; `change` gets what is stored now. */
export async function changeUpdateState(change: (state: UpdateState) => UpdateState): Promise<UpdateState> {
  return db().transaction(async (tx) => {
    const state = change((await loadUpdates(tx)).state);
    await tx.insert(serverUpdates).values({ id: 1, state }).onConflictDoUpdate({ target: serverUpdates.id, set: { state } });
    return state;
  });
}

const refuse = (message: string): never => {
  throw new AuthError(message, 400);
};

function checkedUrl(value: unknown): string | null {
  if (value === null || value === "") return null;
  const url = typeof value === "string" && value.length <= MAX_URL_CHARS ? URL.parse(value.trim()) : null;
  if (!url || !/^https?:$/.test(url.protocol)) return refuse("The address must start with https:// or http://.");
  if (url.username || url.password) return refuse("Leave the user and password out of the address. The token has a field of its own.");
  return url.href;
}

/** `PATCH /api/updates`: what `patch` names. Throws an `AuthError` that says what can't be. */
export async function changeUpdateSettings(patch: unknown, now: Date = new Date()): Promise<void> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) refuse("The settings must be an object.");
  const { restartToken: token, ...rest } = patch as Record<string, unknown>;
  for (const name of Object.keys(rest)) if (!Object.hasOwn(DEFAULTS, name)) refuse(`There is no setting "${name}".`);
  await db().transaction(async (tx) => {
    const { settings: before, state } = await loadUpdates(tx);
    const next = { ...before, ...rest } as UpdateSettings;
    if (typeof next.automatic !== "boolean") refuse("automatic must be true or false.");
    if (!Number.isInteger(next.minute) || next.minute < 0 || next.minute >= DAY_MINUTES) refuse("The time must be a minute of the day.");
    if ("restartUrl" in rest) next.restartUrl = checkedUrl(rest.restartUrl);
    if (next.automatic && !next.restartUrl) refuse("Say how this server is restarted first.");

    let secret: { restartTokenCiphertext: string | null; restartTokenHint: string | null } | undefined;
    if (token !== undefined) {
      const text = token === null ? "" : typeof token === "string" ? token.trim() : refuse("The token must be text.");
      if (text.length > MAX_TOKEN_CHARS || /[^\x21-\x7e]/.test(text)) refuse("This can't be a token.");
      secret = text
        ? { restartTokenCiphertext: encryptSecret(text, TOKEN_CONTEXT), restartTokenHint: tokenHint(text) }
        : { restartTokenCiphertext: null, restartTokenHint: null };
    } else if (!next.restartUrl || (before.restartUrl && new URL(before.restartUrl).origin !== new URL(next.restartUrl).origin)) {
      // The token is the other server's.
      secret = { restartTokenCiphertext: null, restartTokenHint: null };
    }
    // The next one is at the new time, not at once because today's has passed.
    const moved = next.automatic && (!before.automatic || next.minute !== before.minute);
    const set = {
      settings: next,
      ...(moved && { state: { ...state, doneUntil: now.toISOString() } }),
      ...secret,
    };
    await tx.insert(serverUpdates).values({ id: 1, ...set }).onConflictDoUpdate({ target: serverUpdates.id, set });
  });
}
