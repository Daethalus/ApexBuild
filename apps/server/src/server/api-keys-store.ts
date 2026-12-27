// Personal API keys (table `api_keys` in `./db/schema`).
//
// The key is `apex_` plus 32 random bytes; only its SHA-256 hash is stored, so
// the key can be shown exactly once, when it is created. A key acts as its
// account (`apiKeyUser`), and Settings → API keys lists, creates and revokes
// the keys of the signed-in user.
import { createHash, randomBytes } from "node:crypto";

import { and, desc, eq, lt } from "drizzle-orm";

import {
  API_KEY_LIMITS,
  API_KEY_PREFIX,
  type ApiKey,
  type CreateApiKeyRequest,
} from "../lib/api-keys/types.ts";
import type { AuthUser } from "../lib/auth/types.ts";

import { db } from "./db/index.ts";
import { apiKeys, type ApiKeyRow, users } from "./db/schema.ts";
import { providerRows, toAuthUser } from "./auth-store.ts";

export class ApiKeyError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "ApiKeyError";
  }
}

/** How much of the key Settings keeps to tell one key from another. */
const PREFIX_LENGTH = API_KEY_PREFIX.length + 8;

/** Requests update `last_used_at` at most this often, so a key costs no write per call. */
const LAST_USED_UPDATE_MS = 60_000;

/** A key is only worth a database lookup when it looks like one of ours. */
const KEY_SHAPE = /^apex_[A-Za-z0-9_-]{20,200}$/;

const hashKey = (token: string) => createHash("sha256").update(token).digest("hex");

const toApiKey = (row: ApiKeyRow): ApiKey => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  createdAt: row.createdAt.toISOString(),
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  expiresAt: row.expiresAt?.toISOString() ?? null,
});

function normalizeName(value: unknown): string {
  if (value === undefined || value === null) return "API key";
  if (typeof value !== "string") throw new ApiKeyError("`name` must be a string", 400);
  const name = value.replace(/\s+/g, " ").trim();
  if (!name) return "API key";
  if (name.length > API_KEY_LIMITS.name) {
    throw new ApiKeyError(`\`name\` must be at most ${API_KEY_LIMITS.name} characters`, 400);
  }
  return name;
}

function normalizeExpiresInDays(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ApiKeyError("`expiresInDays` must be a whole number of days", 400);
  }
  if (value < 1 || value > API_KEY_LIMITS.expiresInDays) {
    throw new ApiKeyError(
      `\`expiresInDays\` must be between 1 and ${API_KEY_LIMITS.expiresInDays}`,
      400
    );
  }
  return value;
}

/** This user's keys, newest first. Never includes the keys themselves. */
export async function listApiKeys(userId: string): Promise<ApiKey[]> {
  const rows = await db()
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.userId, userId))
    .orderBy(desc(apiKeys.createdAt));
  return rows.map(toApiKey);
}

/**
 * Create a key. The full token is returned once and never stored; only its
 * hash and prefix are. The account can keep `API_KEY_LIMITS.keys` keys at a
 * time, so a forgotten integration can't pile up forever.
 */
export async function createApiKey(
  userId: string,
  body: CreateApiKeyRequest
): Promise<{ key: ApiKey; token: string }> {
  const name = normalizeName(body.name);
  const expiresInDays = normalizeExpiresInDays(body.expiresInDays);
  const existing = await db()
    .select({ id: apiKeys.id })
    .from(apiKeys)
    .where(eq(apiKeys.userId, userId));
  if (existing.length >= API_KEY_LIMITS.keys) {
    throw new ApiKeyError(
      `You already have ${API_KEY_LIMITS.keys} API keys. Revoke one before creating another.`,
      409
    );
  }
  const token = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const [row] = await db()
    .insert(apiKeys)
    .values({
      userId,
      name,
      prefix: token.slice(0, PREFIX_LENGTH),
      tokenHash: hashKey(token),
      expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000) : null,
    })
    .returning();
  return { key: toApiKey(row), token };
}

/** Revoke one of this user's keys. False when it isn't theirs (or already gone). */
export async function deleteApiKey(userId: string, keyId: string): Promise<boolean> {
  const deleted = await db()
    .delete(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.userId, userId)))
    .returning({ id: apiKeys.id });
  return deleted.length > 0;
}

/** Drop this user's expired keys. Cheap, and only called when a key is checked. */
async function deleteExpiredKeys(userId: string): Promise<void> {
  await db()
    .delete(apiKeys)
    .where(and(eq(apiKeys.userId, userId), lt(apiKeys.expiresAt, new Date())));
}

/**
 * The account an API key authenticates, or null when the token is not a key,
 * is unknown, or has expired. Records when the key was last used (throttled).
 */
export async function apiKeyUser(token: string): Promise<AuthUser | null> {
  if (!KEY_SHAPE.test(token)) return null;
  const [row] = await db()
    .select({ key: apiKeys, user: users })
    .from(apiKeys)
    .innerJoin(users, eq(users.id, apiKeys.userId))
    .where(eq(apiKeys.tokenHash, hashKey(token)));
  if (!row) return null;
  if (row.key.expiresAt && row.key.expiresAt.getTime() <= Date.now()) {
    await deleteExpiredKeys(row.key.userId);
    return null;
  }
  const lastUsed = row.key.lastUsedAt?.getTime() ?? 0;
  if (Date.now() - lastUsed > LAST_USED_UPDATE_MS) {
    await db()
      .update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, row.key.id));
  }
  return toAuthUser(row.user, await providerRows(row.user.id));
}
