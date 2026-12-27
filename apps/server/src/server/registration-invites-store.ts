// Invite links for the server itself (Settings → Registration).
//
// With public registration closed (`APEX_ALLOW_REGISTRATION=0`), a new account
// needs a live invite link. These links only prove that a server admin invited
// the person, so the new account continues to the welcome setup like any other
// new account.
//
// A link holds a random token. Only the token's SHA-256 hash is stored, so a
// database leak does not leak live invites. A link works once: the account it
// lets in marks it used, and a used link can't be used again.
import { createHash, randomBytes } from "node:crypto";

import { and, asc, desc, eq, gt, isNull } from "drizzle-orm";

import type {
  CreateRegistrationInviteResponse,
  RegistrationInvite,
  RegistrationInvitePreview,
} from "../lib/auth/types.ts";

import { db, isUuid, type Tx } from "./db/index.ts";
import { registrationInvites, users } from "./db/schema.ts";

const INVITE_TTL_DAYS = 7;
const MAX_INVITE_TTL_DAYS = 30;
const TOKEN_MIN_LENGTH = 20;
const TOKEN_MAX_LENGTH = 200;

export class RegistrationInviteError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "RegistrationInviteError";
  }
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

type Creator = { name: string; email: string } | null;

const toInvite = (
  row: typeof registrationInvites.$inferSelect,
  createdBy: Creator
): RegistrationInvite => ({
  id: row.id,
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
  createdBy,
});

function bodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RegistrationInviteError("Invalid JSON body", 400);
  }
  return body as Record<string, unknown>;
}

function parseDays(value: unknown): number {
  if (value === undefined) return INVITE_TTL_DAYS;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_INVITE_TTL_DAYS
  ) {
    throw new RegistrationInviteError(
      `Invite links last between 1 and ${MAX_INVITE_TTL_DAYS} days.`,
      400
    );
  }
  return value;
}

const creatorOf = (
  row: { name: string; email: string } | null | undefined
): Creator => (row ? { name: row.name, email: row.email } : null);

async function creatorById(userId: string | null): Promise<Creator> {
  if (!userId) return null;
  const [row] = await db()
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, userId));
  return creatorOf(row);
}

/** Create a link. The token is returned once; only its hash is stored. */
export async function createRegistrationInvite(
  userId: string,
  body: unknown
): Promise<CreateRegistrationInviteResponse> {
  const days = parseDays(bodyObject(body).expiresInDays);
  const token = randomBytes(32).toString("base64url");
  const [row] = await db()
    .insert(registrationInvites)
    .values({
      tokenHash: hashToken(token),
      createdBy: userId,
      expiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
    })
    .returning();
  return {
    invite: toInvite(row, await creatorById(userId)),
    token,
  };
}

/** Links that can still be used. Revoked, expired and used links are left out. */
export async function listRegistrationInvites(): Promise<RegistrationInvite[]> {
  const rows = await db()
    .select({
      invite: registrationInvites,
      creatorName: users.name,
      creatorEmail: users.email,
    })
    .from(registrationInvites)
    .leftJoin(users, eq(users.id, registrationInvites.createdBy))
    .where(
      and(
        isNull(registrationInvites.revokedAt),
        isNull(registrationInvites.usedAt),
        gt(registrationInvites.expiresAt, new Date())
      )
    )
    .orderBy(desc(registrationInvites.createdAt), asc(registrationInvites.id));
  return rows.map((row) =>
    toInvite(
      row.invite,
      row.creatorName === null
        ? null
        : creatorOf({ name: row.creatorName, email: row.creatorEmail ?? "" })
    )
  );
}

/** Revoke one live link. Returns false when it doesn't exist, was revoked or was used. */
export async function revokeRegistrationInvite(inviteId: string): Promise<boolean> {
  if (!isUuid(inviteId)) return false;
  const rows = await db()
    .update(registrationInvites)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(registrationInvites.id, inviteId),
        isNull(registrationInvites.revokedAt),
        isNull(registrationInvites.usedAt)
      )
    )
    .returning({ id: registrationInvites.id });
  return rows.length > 0;
}

function validToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.length >= TOKEN_MIN_LENGTH &&
    token.length <= TOKEN_MAX_LENGTH
  );
}

/** What a valid link shows before its recipient signs up. Null when it is unusable. */
export async function registrationInvitePreview(
  token: string
): Promise<RegistrationInvitePreview | null> {
  if (!validToken(token)) return null;
  const [row] = await db()
    .select({
      expiresAt: registrationInvites.expiresAt,
      creatorName: users.name,
      creatorEmail: users.email,
    })
    .from(registrationInvites)
    .leftJoin(users, eq(users.id, registrationInvites.createdBy))
    .where(
      and(
        eq(registrationInvites.tokenHash, hashToken(token)),
        isNull(registrationInvites.revokedAt),
        isNull(registrationInvites.usedAt),
        gt(registrationInvites.expiresAt, new Date())
      )
    );
  if (!row) return null;
  return {
    invitedBy: row.creatorName || row.creatorEmail || "A server admin",
    expiresAt: row.expiresAt.toISOString(),
  };
}

/**
 * Mark a live link used by the account it let in. The conditional update is
 * the single point where a link is used up: of several concurrent callers only
 * one gets a row back. Used by registration, inside the account's transaction.
 */
export async function claimRegistrationInvite(
  tx: Tx,
  token: string,
  userId: string
): Promise<boolean> {
  if (!validToken(token)) return false;
  const rows = await tx
    .update(registrationInvites)
    .set({ usedAt: new Date(), usedBy: userId })
    .where(
      and(
        eq(registrationInvites.tokenHash, hashToken(token)),
        isNull(registrationInvites.revokedAt),
        isNull(registrationInvites.usedAt),
        gt(registrationInvites.expiresAt, new Date())
      )
    )
    .returning({ id: registrationInvites.id });
  return rows.length > 0;
}
