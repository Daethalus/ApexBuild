// Contract between the `/api/api-keys` route handlers and Settings → API keys.
//
// An API key belongs to one account and acts as that account: every workspace
// the account can open, every session, task and workflow it has. The key
// itself is shown once, when it is created; afterwards only its prefix and
// timestamps can be read.

export const API_KEY_LIMITS = {
  name: 80,
  /** Keys one account can have at a time. */
  keys: 25,
  /** Longest lifetime a key can be created with, in days. */
  expiresInDays: 3_650,
} as const;

/** What a key looks like before the rest of it: `apex_` plus random characters. */
export const API_KEY_PREFIX = "apex_";

/** A key as Settings → API keys lists it. Never includes the key itself. */
export type ApiKey = {
  id: string;
  name: string;
  /** The start of the key (`apex_ab12cd34`), so keys can be told apart. */
  prefix: string;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601; the last request the key authenticated, or null when unused. */
  lastUsedAt: string | null;
  /** ISO 8601; null when the key never expires. */
  expiresAt: string | null;
};

export type ApiKeysResponse = { keys: ApiKey[] };

/** Body of `POST /api/api-keys`. */
export type CreateApiKeyRequest = {
  /** What the key is for, e.g. "Claude Desktop". Defaults to "API key". */
  name?: string;
  /** Days until the key stops working. Omitted or null: it never expires. */
  expiresInDays?: number | null;
};

/** Returned once by `POST /api/api-keys`: the key itself is not stored. */
export type CreateApiKeyResponse = {
  key: ApiKey;
  /** The full key. Send it to the MCP server as `APEX_API_KEY`. */
  token: string;
};
