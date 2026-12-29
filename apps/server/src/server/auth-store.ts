// Accounts, sign-in sessions and provider linking (tables in `./db/schema`).
//
// Passwords use Node's scrypt with a per-password salt. Browser sessions use a
// random token in an httpOnly cookie; only the token's SHA-256 is stored.
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { userInfo } from "node:os";
import { promisify } from "node:util";

import { and, asc, eq, isNull, lt, ne } from "drizzle-orm";

import {
  type AuthUser,
  isOAuthProvider,
  type OAuthProvider,
} from "../lib/auth/types.ts";
import { authCookie } from "../lib/auth/constants.ts";

import { currentRequest, requestCookie } from "../http/context.ts";
import { isLocalMode } from "./config.ts";
import { db, isUniqueViolation, type Tx } from "./db/index.ts";
import {
  authSessions,
  oauthAccounts,
  type UserRow,
  users,
  workspaceMembers,
} from "./db/schema.ts";
import { createPersonalOrganization } from "./organizations-store.ts";
import { claimRegistrationAccess, REGISTRATION_CLOSED_MESSAGE } from "./registration.ts";

const scrypt = promisify(scryptCallback);

export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;
/** A paired device's (`devices.ts`): pairing it again needs someone at the computer. Browsers keep no cookie much longer. */
const DEVICE_TTL_MS = 1000 * 60 * 60 * 24 * 365;
const LAST_USED_UPDATE_MS = 60_000;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 200;
export const NAME_LIMIT = 80;

export class AuthError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "AuthError";
  }
}

type ProviderRow = { provider: string };

const toProviders = (rows: ProviderRow[]): OAuthProvider[] =>
  rows.map((row) => row.provider).filter(isOAuthProvider);

export function normalizeEmail(value: unknown): string {
  if (typeof value !== "string") throw new AuthError("Email is required", 400);
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AuthError("Enter a valid email address", 400);
  }
  return email;
}

export function normalizeName(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") throw new AuthError("Name must be text", 400);
  const name = value.replace(/\s+/g, " ").trim();
  if (name.length > NAME_LIMIT) {
    throw new AuthError(`Name must be at most ${NAME_LIMIT} characters`, 400);
  }
  return name;
}

export function normalizePassword(value: unknown, field = "Password"): string {
  if (typeof value !== "string") throw new AuthError(`${field} is required`, 400);
  if (value.length < PASSWORD_MIN_LENGTH) {
    throw new AuthError(`${field} must be at least ${PASSWORD_MIN_LENGTH} characters`, 400);
  }
  if (value.length > PASSWORD_MAX_LENGTH) {
    throw new AuthError(`${field} must be at most ${PASSWORD_MAX_LENGTH} characters`, 400);
  }
  return value;
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = (await scrypt(password.normalize("NFKC"), salt, 64)) as Buffer;
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

async function verifyPasswordHash(password: string, stored: string): Promise<boolean> {
  const [algorithm, saltText, keyText] = stored.split("$");
  if (algorithm !== "scrypt" || !saltText || !keyText) return false;
  const expected = Buffer.from(keyText, "base64");
  const actual = (await scrypt(
    password.normalize("NFKC"),
    Buffer.from(saltText, "base64"),
    expected.length
  )) as Buffer;
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function providerRows(userId: string): Promise<OAuthProvider[]> {
  const rows = await db()
    .select({ provider: oauthAccounts.provider })
    .from(oauthAccounts)
    .where(eq(oauthAccounts.userId, userId));
  return toProviders(rows);
}

export async function toAuthUser(row: UserRow, providers: OAuthProvider[]): Promise<AuthUser> {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    avatarUrl: row.avatarUrl,
    hasPassword: !!row.passwordHash,
    providers,
    serverAdmin: row.serverAdmin,
    setupDone: row.setupDoneAt !== null,
  };
}

export async function userById(id: string): Promise<AuthUser | null> {
  const [row] = await db().select().from(users).where(eq(users.id, id));
  return row ? await toAuthUser(row, await providerRows(id)) : null;
}

/** They left the welcome setup for the app. The first time counts. */
export async function finishSetup(userId: string): Promise<void> {
  await db()
    .update(users)
    .set({ setupDoneAt: new Date() })
    .where(and(eq(users.id, userId), isNull(users.setupDoneAt)));
}

export async function userByEmail(email: string): Promise<UserRow | null> {
  const [row] = await db().select().from(users).where(eq(users.email, email));
  return row ?? null;
}

/** The token in the request's cookie, if any. */
export async function authToken(): Promise<string | null> {
  return requestCookie(currentRequest(), authCookie());
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** The signed-in user for this request, or null when the cookie is missing or stale. */
export async function getAuthUser(): Promise<AuthUser | null> {
  const token = await authToken();
  if (!token) return null;
  const [row] = await db()
    .select({
      id: authSessions.id,
      userId: authSessions.userId,
      expiresAt: authSessions.expiresAt,
      device: authSessions.device,
      lastUsedAt: authSessions.lastUsedAt,
    })
    .from(authSessions)
    .where(eq(authSessions.tokenHash, hashToken(token)));
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  const user = await userById(row.userId);
  if (!user || row.device === null) return user;
  if (Date.now() - row.lastUsedAt.getTime() > LAST_USED_UPDATE_MS) {
    await db().update(authSessions).set({ lastUsedAt: new Date() }).where(eq(authSessions.id, row.id));
  }
  return { ...user, viaDevice: true };
}

/** Create a browser session, or with `device` a paired device's, and return its cookie value. */
export async function createAuthSession(
  userId: string,
  tx?: Tx,
  device: string | null = null
): Promise<{ token: string; expiresAt: Date }> {
  const conn = tx ?? db();
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + (device === null ? SESSION_TTL_MS : DEVICE_TTL_MS));
  // Drop stale rows as we go; the expiry index makes this cheap.
  await conn.delete(authSessions).where(lt(authSessions.expiresAt, new Date()));
  await conn.insert(authSessions).values({
    userId,
    tokenHash: hashToken(token),
    device,
    expiresAt,
  });
  return { token, expiresAt };
}

/** Remove one browser session (sign out). */
export async function deleteAuthSession(token: string): Promise<void> {
  await db().delete(authSessions).where(eq(authSessions.tokenHash, hashToken(token)));
}

/** Remove every browser session of a user except `keepToken` (if given). */
export async function deleteOtherAuthSessions(userId: string, keepToken?: string | null): Promise<void> {
  await db()
    .delete(authSessions)
    .where(
      and(
        eq(authSessions.userId, userId),
        ...(keepToken ? [ne(authSessions.tokenHash, hashToken(keepToken))] : [])
      )
    );
}

/**
 * Create an account, and the organization every account starts with, named
 * after them.
 */
async function createUserRow(
  tx: Tx,
  input: {
    email: string;
    name: string;
    passwordHash: string | null;
    avatarUrl?: string | null;
    /** Default: the first account of a fresh server is its server admin. */
    serverAdmin?: boolean;
  }
): Promise<UserRow> {
  // The first account on an empty server owns it, so it can manage the server
  // before it has a workspace. `ensureAdminAccount` covers servers upgraded
  // before this flag existed. Two simultaneous first sign-ups both winning is
  // harmless: a server may have several admins.
  const [first] = await tx.select({ id: users.id }).from(users).limit(1);
  const [row] = await tx
    .insert(users)
    .values({
      email: input.email,
      name: input.name,
      passwordHash: input.passwordHash,
      avatarUrl: input.avatarUrl ?? null,
      serverAdmin: input.serverAdmin ?? !first,
    })
    .returning();
  await createPersonalOrganization(tx, row);
  return row;
}

/** The invite token a request came with, if it has one. */
function inviteToken(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * A unique account. The account, its browser session and the invite link that
 * let it in are one transaction: a failed signup leaves the link unused.
 * Handles the email race with a friendly 409.
 */
export async function registerUser(body: {
  email: unknown;
  password: unknown;
  name?: unknown;
  invite?: unknown;
}): Promise<{ user: AuthUser; token: string; expiresAt: Date }> {
  const email = normalizeEmail(body.email);
  const password = normalizePassword(body.password);
  const name = normalizeName(body.name);
  const passwordHash = await hashPassword(password);
  let created: { row: UserRow; session: { token: string; expiresAt: Date } };
  try {
    created = await db().transaction(async (tx) => {
      const row = await createUserRow(tx, { email, name, passwordHash });
      if (!(await claimRegistrationAccess(tx, inviteToken(body.invite), row.id))) {
        throw new AuthError(REGISTRATION_CLOSED_MESSAGE, 403);
      }
      return { row, session: await createAuthSession(row.id, tx) };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AuthError("An account with this email already exists", 409);
    }
    throw error;
  }
  return {
    user: await toAuthUser(created.row, []),
    token: created.session.token,
    expiresAt: created.session.expiresAt,
  };
}

/**
 * Keep the server admin role from disappearing when a server is upgraded or
 * configured from the environment:
 *
 * - The operator's account (APEX_ADMIN_EMAIL, APEX_ADMIN_PASSWORD and the
 *   optional APEX_ADMIN_NAME) is created when missing and made a server admin.
 *   Its password is never reset, so a change made in the app sticks.
 * - Without APEX_ADMIN_EMAIL, a server whose accounts all predate
 *   `users.server_admin` makes its oldest account an admin, like the old rule.
 *   A fresh server needs nothing: its first account is created as an admin.
 *
 * Sign-up rules don't apply to the operator's account: this is how a server
 * with closed registration gets its first user.
 */
export async function ensureAdminAccount(): Promise<"created" | "exists" | "unset"> {
  const rawEmail = process.env.APEX_ADMIN_EMAIL?.trim();
  const rawPassword = process.env.APEX_ADMIN_PASSWORD;
  if (!rawEmail && !rawPassword) {
    await ensureServerAdminExists();
    return "unset";
  }
  if (!rawEmail || !rawPassword) {
    throw new Error("Set both APEX_ADMIN_EMAIL and APEX_ADMIN_PASSWORD, or neither.");
  }
  const email = normalizeEmail(rawEmail);
  const password = normalizePassword(rawPassword, "APEX_ADMIN_PASSWORD");
  const name = normalizeName(process.env.APEX_ADMIN_NAME?.trim() || "Admin");
  const existing = await userByEmail(email);
  if (existing) {
    // The operator's account keeps its rights across restarts. Anyone else
    // can still be granted or stripped of the role in Settings → Registration.
    if (!existing.serverAdmin) {
      await db()
        .update(users)
        .set({ serverAdmin: true, updatedAt: new Date() })
        .where(eq(users.id, existing.id));
    }
    return "exists";
  }
  try {
    const passwordHash = await hashPassword(password);
    await db().transaction((tx) => createUserRow(tx, { email, name, passwordHash, serverAdmin: true }));
    return "created";
  } catch (error) {
    // It was created meanwhile.
    if (isUniqueViolation(error)) return "exists";
    throw error;
  }
}

/** The address of `local` mode's owner: nobody signs in or gets mail with it. */
const LOCAL_OWNER_EMAIL = "owner@apexbuild.local";

/**
 * `local` mode's owner, created on the first start: a server admin without a
 * password. On a data directory that already has accounts (one that ran in
 * `server` mode) it is the oldest server admin. Returns the account's id.
 */
export async function ensureLocalOwner(): Promise<string> {
  await ensureServerAdminExists();
  return db().transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.serverAdmin, true))
      .orderBy(asc(users.createdAt), asc(users.id))
      .limit(1);
    if (owner) return owner.id;
    const row = await createUserRow(tx, {
      email: LOCAL_OWNER_EMAIL,
      name: localUserName(),
      passwordHash: null,
      serverAdmin: true,
    });
    return row.id;
  });
}

/** The computer account's name, for the owner to change later. */
function localUserName(): string {
  try {
    return userInfo().username.slice(0, NAME_LIMIT) || "Owner";
  } catch {
    return "Owner";
  }
}

/** Give the oldest account the role when the server has no admin at all. */
async function ensureServerAdminExists(): Promise<void> {
  const [admin] = await db()
    .select({ id: users.id })
    .from(users)
    .where(eq(users.serverAdmin, true))
    .limit(1);
  if (admin) return;
  const [oldest] = await db()
    .select({ id: users.id })
    .from(users)
    .orderBy(asc(users.createdAt), asc(users.id))
    .limit(1);
  if (!oldest) return;
  await db()
    .update(users)
    .set({ serverAdmin: true, updatedAt: new Date() })
    .where(eq(users.id, oldest.id));
}

/** `local` mode has no passwords, not even one an account got when the data directory was a server's. */
function refuseInLocalMode(): void {
  if (isLocalMode()) throw new AuthError("The desktop app has no passwords. Other devices are paired with it instead.", 403);
}

/** Check email and password. The error is deliberately vague. */
export async function loginUser(body: {
  email: unknown;
  password: unknown;
}): Promise<{ user: AuthUser; token: string; expiresAt: Date }> {
  refuseInLocalMode();
  const email = normalizeEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new AuthError("Incorrect email or password", 401);
  }
  const row = await userByEmail(email);
  if (!row?.passwordHash || !(await verifyPasswordHash(password, row.passwordHash))) {
    throw new AuthError("Incorrect email or password", 401);
  }
  const session = await createAuthSession(row.id);
  return {
    user: await toAuthUser(row, await providerRows(row.id)),
    token: session.token,
    expiresAt: session.expiresAt,
  };
}

/**
 * Change the password. Users with a password must confirm it; OAuth-only users
 * may set their first password while signed in. Other browser sessions are
 * signed out.
 */
export async function changePassword(
  userId: string,
  body: { currentPassword?: unknown; newPassword: unknown },
  keepToken?: string | null
): Promise<AuthUser> {
  refuseInLocalMode();
  const [row] = await db().select().from(users).where(eq(users.id, userId));
  if (!row) throw new AuthError("Account not found", 404);
  if (row.passwordHash) {
    const current = typeof body.currentPassword === "string" ? body.currentPassword : "";
    if (!current || !(await verifyPasswordHash(current, row.passwordHash))) {
      throw new AuthError("Current password is incorrect", 400);
    }
  }
  const next = normalizePassword(body.newPassword, "New password");
  const [updated] = await db()
    .update(users)
    .set({ passwordHash: await hashPassword(next), updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning();
  await deleteOtherAuthSessions(userId, keepToken);
  return await toAuthUser(updated, await providerRows(userId));
}

/** Link a provider identity to an account. Safe to call twice. */
export async function linkOAuthAccount(
  userId: string,
  provider: OAuthProvider,
  providerAccountId: string,
  tx?: Tx
): Promise<void> {
  try {
    await (tx ?? db()).insert(oauthAccounts).values({ userId, provider, providerAccountId });
  } catch (error) {
    // A concurrent callback linked it first; the existing link is what we want.
    if (!isUniqueViolation(error)) throw error;
  }
}

export async function oauthUser(
  provider: OAuthProvider,
  providerAccountId: string
): Promise<AuthUser | null> {
  const [row] = await db()
    .select({ userId: oauthAccounts.userId })
    .from(oauthAccounts)
    .where(
      and(
        eq(oauthAccounts.provider, provider),
        eq(oauthAccounts.providerAccountId, providerAccountId)
      )
    );
  return row ? userById(row.userId) : null;
}

/**
 * Find the account for a provider identity, link it to an account with the
 * same verified email, or create a new account. OAuth-only accounts have no
 * password until the user sets one in Settings -> Account.
 */
export async function findOrCreateOAuthUser(input: {
  provider: OAuthProvider;
  providerAccountId: string;
  email: string;
  name: string;
  avatarUrl?: string | null;
  /** The registration invite link the sign-in came from; lets a new account in when sign-up is closed. */
  invite?: string | null;
}): Promise<AuthUser> {
  const existing = await oauthUser(input.provider, input.providerAccountId);
  if (existing) return existing;

  const email = normalizeEmail(input.email);
  const name = normalizeName(input.name);
  let row = await userByEmail(email);
  if (!row) {
    try {
      row = await db().transaction(async (tx) => {
        const newRow = await createUserRow(tx, {
          email,
          name,
          passwordHash: null,
          avatarUrl: input.avatarUrl,
        });
        if (!(await claimRegistrationAccess(tx, input.invite ?? null, newRow.id))) {
          throw new AuthError(REGISTRATION_CLOSED_MESSAGE, 403);
        }
        return newRow;
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // Another callback created the account between our lookup and insert.
      row = await userByEmail(email);
      if (!row) throw error;
    }
  }
  await linkOAuthAccount(row.id, input.provider, input.providerAccountId);
  return toAuthUser(row, await providerRows(row.id));
}

/** Whether the user has created (or joined) at least one workspace. */
export async function hasWorkspace(userId: string): Promise<boolean> {
  const [row] = await db()
    .select({ workspaceId: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId))
    .limit(1);
  return !!row;
}
