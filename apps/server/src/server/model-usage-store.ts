// A user's model usage for the sidebar: each provider is read with the user's
// model secrets (`model-usage.ts`, docs/user-ownership.md), and the answers
// are kept for a few minutes so every open tab's polling doesn't become
// provider requests.
// Claude's header probe is a real (one-token) Messages request, so its answers
// are kept longest. An answer is dropped as soon as the secrets it was read
// with change.
import { createHash } from "node:crypto";

import {
  type ModelUsageList,
  type ProviderUsage,
  USAGE_PROVIDERS,
  type UsageProviderId,
} from "@apex/protocol/model-usage";

import { db } from "./db/index.ts";
import { loadUserModelSecrets } from "./model-secrets-store.ts";
import { readClaudeUsage, readCodexUsage, readOpenCodeGoUsage } from "./model-usage.ts";

const FRESH_MS = 2 * 60_000;
const PROBE_FRESH_MS = 5 * 60_000;
const ERROR_FRESH_MS = 60_000;
/** A refresh the user asks for still reuses an answer this recent. */
const REFRESH_FLOOR_MS = 20_000;
const MAX_ENTRIES = 2_000;

type Read = { usage: ProviderUsage; freshMs: number };
type Reader = { fingerprint: string; read: () => Promise<Read> };
type Entry = { fingerprint: string; at: number; freshMs: number; usage: Promise<ProviderUsage> };

// On globalThis, so the separate module instances Next.js may create for
// different routes share one cache (as `db()` does).
const store = globalThis as unknown as {
  __apexModelUsage?: { entries: Map<string, Entry>; headerOnlyTokens: Set<string> };
};
const cache = () => (store.__apexModelUsage ??= { entries: new Map(), headerOnlyTokens: new Set() });

/** Identifies credentials without keeping them. */
const fingerprint = (...values: (string | undefined)[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("base64url");

/** Usage of every provider in `USAGE_PROVIDERS`, read with the user's model secrets. */
export async function userModelUsage(
  userId: string,
  { refresh = false }: { refresh?: boolean } = {}
): Promise<ModelUsageList> {
  const secrets = await db().transaction((tx) => loadUserModelSecrets(tx, userId));
  const { CLAUDE_CODE_OAUTH_TOKEN: oauthToken, ANTHROPIC_API_KEY: apiKey, OPENCODE_API_KEY: openCodeKey } = secrets;

  const readers: Record<UsageProviderId, Reader> = {
    anthropic: {
      fingerprint: fingerprint(oauthToken, apiKey),
      read: async () => {
        const { headerOnlyTokens } = cache();
        const token = oauthToken ? fingerprint(oauthToken) : null;
        const { usage, scopeDenied, probed } = await readClaudeUsage(
          { oauthToken, apiKey },
          { skipUsageEndpoint: token !== null && headerOnlyTokens.has(token) }
        );
        if (scopeDenied && token) {
          if (headerOnlyTokens.size >= MAX_ENTRIES) headerOnlyTokens.clear();
          headerOnlyTokens.add(token);
        }
        return { usage, freshMs: freshness(usage, probed ? PROBE_FRESH_MS : FRESH_MS) };
      },
    },
    openai: {
      fingerprint: fingerprint(secrets.CODEX_AUTH_JSON, secrets.OPENAI_API_KEY),
      read: async () => {
        const usage = await readCodexUsage(secrets.CODEX_AUTH_JSON, secrets.OPENAI_API_KEY);
        return { usage, freshMs: freshness(usage, FRESH_MS) };
      },
    },
    "opencode-go": {
      fingerprint: fingerprint(openCodeKey),
      read: async () => {
        const usage = await readOpenCodeGoUsage(openCodeKey);
        return { usage, freshMs: freshness(usage, FRESH_MS) };
      },
    },
  };

  const providers = await Promise.all(
    USAGE_PROVIDERS.map((id) => cached(`${userId}:${id}`, readers[id], refresh))
  );
  return { providers };
}

const freshness = (usage: ProviderUsage, okMs: number) => (usage.state === "error" ? ERROR_FRESH_MS : okMs);

function cached(key: string, reader: Reader, refresh: boolean): Promise<ProviderUsage> {
  const { entries } = cache();
  const entry = entries.get(key);
  if (entry && entry.fingerprint === reader.fingerprint) {
    const age = Date.now() - entry.at;
    // A pending read counts as fresh, so concurrent requests share it.
    if (age < (refresh ? Math.min(REFRESH_FLOOR_MS, entry.freshMs) : entry.freshMs)) return entry.usage;
  }

  const next: Entry = {
    fingerprint: reader.fingerprint,
    at: Date.now(),
    freshMs: ERROR_FRESH_MS,
    usage: reader.read().then(
      ({ usage, freshMs }) => {
        next.freshMs = freshMs;
        return usage;
      },
      (err: unknown) => {
        if (entries.get(key) === next) entries.delete(key);
        throw err;
      }
    ),
  };
  // Re-inserted, so the Map's order is least recently read first.
  entries.delete(key);
  entries.set(key, next);
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  return next.usage;
}
