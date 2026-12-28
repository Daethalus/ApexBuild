// Who may create an account. The first account on an empty server always may:
// it owns the server, and registration is closed from then on, for
// email/password and OAuth alike, unless a server admin opens it
// (`PATCH /api/registration`). While it is closed, a new account needs a live
// registration invite a server admin creates in Settings → Registration.
// `local` mode has its one owner account and never another: whoever could add
// one with an API key would get a browser session, which can do more than a key.
import { ne } from "drizzle-orm";

import { isLocalMode } from "./config.ts";
import { db, type Tx } from "./db/index.ts";
import { serverSettings, users } from "./db/schema.ts";
import {
  claimRegistrationInvite,
  registrationInvitePreview,
} from "./registration-invites-store.ts";

export const REGISTRATION_CLOSED_MESSAGE =
  "Registration is closed on this server. Ask a server admin for an invite link.";

/** Whether anyone may sign up: the server admins' setting, closed by default. */
export async function registrationOpen(tx?: Tx): Promise<boolean> {
  const [row] = await (tx ?? db()).select({ open: serverSettings.registrationOpen }).from(serverSettings);
  return row?.open ?? false;
}

/** Open or close sign-up. */
export async function setRegistrationOpen(open: boolean): Promise<void> {
  await db()
    .insert(serverSettings)
    .values({ id: 1, registrationOpen: open })
    .onConflictDoUpdate({ target: serverSettings.id, set: { registrationOpen: open, updatedAt: new Date() } });
}

/** Whether a new account may be created, given the invite token it came with. */
export async function canRegister(inviteToken?: string | null): Promise<boolean> {
  if (isLocalMode()) return false;
  if (await registrationOpen()) return true;
  if (inviteToken && (await registrationInvitePreview(inviteToken))) return true;
  const [row] = await db().select({ id: users.id }).from(users).limit(1);
  return !row;
}

/**
 * Claim what lets a new account in: a live registration invite (used up
 * here), or the first account on a server with none. Call inside the
 * transaction that creates the account, so a signup that fails leaves the
 * link unused. False means registration is closed and the link, if any,
 * can't be used.
 */
export async function claimRegistrationAccess(
  tx: Tx,
  inviteToken: string | null,
  userId: string
): Promise<boolean> {
  if (isLocalMode()) return false;
  if (inviteToken && (await claimRegistrationInvite(tx, inviteToken, userId))) return true;
  if (await registrationOpen(tx)) return true;
  const [other] = await tx
    .select({ id: users.id })
    .from(users)
    .where(ne(users.id, userId))
    .limit(1);
  return !other;
}
