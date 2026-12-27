// Who may create an account. APEX_ALLOW_REGISTRATION=0 closes sign-up, for
// email/password and OAuth alike. New accounts then need a live registration
// invite a server admin creates in Settings → Registration — except the first
// account on an empty server: someone has to create the first workspace.
import { ne } from "drizzle-orm";

import { db, type Tx } from "./db/index.ts";
import { users } from "./db/schema.ts";
import {
  claimRegistrationInvite,
  registrationInvitePreview,
} from "./registration-invites-store.ts";

export const REGISTRATION_CLOSED_MESSAGE =
  "Registration is closed on this server. Ask a server admin for an invite link.";

/** Whether anyone may sign up (APEX_ALLOW_REGISTRATION, open unless `0`). */
export function registrationOpen(): boolean {
  return process.env.APEX_ALLOW_REGISTRATION?.trim() !== "0";
}

/** Whether a new account may be created, given the invite token it came with. */
export async function canRegister(inviteToken?: string | null): Promise<boolean> {
  if (registrationOpen()) return true;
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
  if (inviteToken && (await claimRegistrationInvite(tx, inviteToken, userId))) return true;
  if (registrationOpen()) return true;
  const [other] = await tx
    .select({ id: users.id })
    .from(users)
    .where(ne(users.id, userId))
    .limit(1);
  return !other;
}
