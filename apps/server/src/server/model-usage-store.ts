// A user's model usage for the sidebar: the limits of the credential a run
// would use. That is the user's model secret for the provider
// (`@apex/runner/model-usage`), or in `local` mode without one the computer's
// own sign-in (`computer-usage.ts`). In `server` mode the machine's sign-ins
// aren't the accounts', so they are never read. The answers are kept for a few
// minutes so every open tab's polling doesn't become provider requests.
// Claude's header probe is a real (one-token) Messages request, so its answers
// are kept longest. An answer is dropped as soon as the secrets it was read
// with change; a sign-in on the computer shows up when it expires.
import { createHash } from "node:crypto";

import {
  type ModelUsageList,
  type ProviderUsage,
  USAGE_PROVIDERS,
  type UsageProviderId,
} from "@apex/protocol/model-usage";

import { readClaudeUsage, readCodexUsage, readOpenCodeGoUsage } from "@apex/runner/model-usage";

import { readComputerUsage } from "./computer-usage.ts";
import { isLocalMode } from "./config.ts";
import { db } from "./db/index.ts";
import { loadUserModelSecrets } from "./model-secrets-store.ts";

const FRESH_MS = 2 * 60_000;
const PROBE_FRESH_MS = 5 * 60_000;
const ERROR_FRESH_MS = 60_000;
/** A refresh the user asks for still reuses an answer this recent. */
const REFRESH_FLOOR_MS = 20_000;
const MAX_ENTRIES = 2_000;

type Read = { usage: ProviderUsage; freshMs: number };
type Reader = { fingerprint: string; read: () => Promise<Read> };
type Entry = {
  fingerprint: string;
  at: number;
  freshMs: number;
  /** What a refresh still reuses. Infinite while it is being read. */
  floorMs: number;
  usage: Promise<ProviderUsage>;
};

// On globalThis, so the separate module instances Next.js may create for
// different routes share one cache (as `db()` does).
const store = globalThis as unknown as {
  __apexModelUsage?: { entries: Map<string, Entry>; headerOnlyTokens: Set<string> };
};
const cache = () => (store.__apexModelUsage ??= { entries: new Map(), headerOnlyTokens: new Set() });

/** Identifies credentials without keeping them. */
const fingerprint = (...values: (string | undefined)[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("base64url");

/**
 * Usage of every provider in `USAGE_PROVIDERS`: what the user's runs would use.
 * With `waitMs`, those not read by then are left out; the read goes on and a
 * later call gets it.
 */
export async function userModelUsage(
  userId: string,
  { refresh = false, waitMs }: { refresh?: boolean; waitMs?: number } = {}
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

  // Any secret of a provider replaces all of the computer's credentials for it, as in a run.
  const configured: Record<UsageProviderId, boolean> = {
    anthropic: Boolean(oauthToken || apiKey),
    openai: Boolean(secrets.CODEX_AUTH_JSON || secrets.OPENAI_API_KEY),
    "opencode-go": Boolean(openCodeKey),
  };
  const readerOf = (id: UsageProviderId) => (isLocalMode() && !configured[id] ? computerReader(id) : readers[id]);

  const reads = USAGE_PROVIDERS.map((id) => cached(`${userId}:${id}`, readerOf(id), refresh));
  if (waitMs === undefined) return { providers: await Promise.all(reads) };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    const ready = await Promise.all(reads.map((read) => Promise.race([read, deadline])));
    return { providers: ready.filter((usage) => usage !== null) };
  } finally {
    clearTimeout(timer);
  }
}

const computerReader = (id: UsageProviderId): Reader => ({
  fingerprint: "computer",
  read: async () => {
    const { usage, probed } = await readComputerUsage(id);
    return { usage, freshMs: freshness(usage, probed ? PROBE_FRESH_MS : FRESH_MS) };
  },
});

const freshness = (usage: ProviderUsage, okMs: number) => (usage.state === "error" ? ERROR_FRESH_MS : okMs);

function cached(key: string, reader: Reader, refresh: boolean): Promise<ProviderUsage> {
  const { entries } = cache();
  const entry = entries.get(key);
  if (entry && entry.fingerprint === reader.fingerprint) {
    const age = Date.now() - entry.at;
    if (age < (refresh ? entry.floorMs : entry.freshMs)) return entry.usage;
  }

  const next: Entry = {
    fingerprint: reader.fingerprint,
    at: Date.now(),
    // Concurrent requests share a pending read.
    freshMs: Infinity,
    floorMs: Infinity,
    usage: reader.read().then(
      ({ usage, freshMs }) => {
        next.at = Date.now();
        next.freshMs = freshMs;
        // Somebody who just signed in on the computer sees it at once.
        next.floorMs = usage.source === "computer" && usage.state !== "ok" ? 0 : REFRESH_FLOOR_MS;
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
