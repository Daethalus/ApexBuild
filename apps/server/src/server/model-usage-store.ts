// A user's model usage, for the sidebar and to choose a run's secret: the
// limits of the credentials a run could use. Those are the user's model secrets
// (`@apex/runner/model-usage`), or in `local` mode without one the computer's
// own sign-in (`computer-usage.ts`). In `server` mode the machine's sign-ins
// aren't the accounts', so they are never read. The answers are kept for a few
// minutes so every open tab's polling doesn't become provider requests.
// Claude's header probe is a real (one-token) Messages request, so its answers
// are kept longest. An answer is dropped as soon as the secret it was read
// with changes; a sign-in on the computer shows up when it expires.
import { createHash } from "node:crypto";

import { providerOfSecret } from "@apex/protocol/model-secrets";
import {
  type ComputerUsageProviderId,
  type ModelUsageList,
  type ProviderUsage,
  USAGE_PROVIDERS,
  type UsageProviderId,
} from "@apex/protocol/model-usage";

import { readClaudeUsage, readCodexUsage, readOpenCodeGoUsage, readTokenPassUsage } from "@apex/runner/model-usage";

import { readComputerUsage } from "./computer-usage.ts";
import { isLocalMode } from "./config.ts";
import { db } from "./db/index.ts";
import { loadUserModelSecrets, type UserModelSecret } from "./model-secrets-store.ts";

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
  /** The newest answer, while `usage` is being read. */
  last: ProviderUsage | null;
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

/** How to read the usage behind one of the user's secrets. */
function secretReader({ name, value }: UserModelSecret): Reader {
  const plain = (read: () => Promise<ProviderUsage>): Reader => ({
    fingerprint: fingerprint(name, value),
    read: async () => {
      const usage = await read();
      return { usage, freshMs: freshness(usage, FRESH_MS) };
    },
  });
  switch (name) {
    case "CLAUDE_CODE_OAUTH_TOKEN":
      return claudeTokenReader(value);
    case "ANTHROPIC_API_KEY":
      return plain(async () => (await readClaudeUsage({ apiKey: value })).usage);
    case "CODEX_AUTH_JSON":
      return plain(() => readCodexUsage(value, undefined));
    case "OPENAI_API_KEY":
      return plain(() => readCodexUsage(undefined, value));
    case "OPENCODE_API_KEY":
      return plain(() => readOpenCodeGoUsage(value));
    case "VERCEL_TOKEN_PASS_API_KEY":
      return plain(() => readTokenPassUsage(value));
    case "OPENAI_COMPATIBLE_API_KEY":
    case "COMMAND_CODE_API_KEY":
      // Not one of `USAGE_PROVIDERS`, so nothing asks for it.
      throw new Error("An endpoint has no plan to read.");
  }
}

const claudeTokenReader = (oauthToken: string): Reader => {
  const token = fingerprint(oauthToken);
  return {
    fingerprint: token,
    read: async () => {
      const { headerOnlyTokens } = cache();
      const { usage, scopeDenied, probed } = await readClaudeUsage(
        { oauthToken },
        { skipUsageEndpoint: headerOnlyTokens.has(token) }
      );
      if (scopeDenied) {
        if (headerOnlyTokens.size >= MAX_ENTRIES) headerOnlyTokens.clear();
        headerOnlyTokens.add(token);
      }
      return { usage, freshMs: freshness(usage, probed ? PROBE_FRESH_MS : FRESH_MS) };
    },
  };
};

/** What a provider without any credential answers; nothing is asked. */
const missingReader = (id: UsageProviderId): Reader => ({
  fingerprint: "none",
  read: async () => {
    const usage = await MISSING[id]();
    return { usage, freshMs: FRESH_MS };
  },
});

const MISSING: Record<UsageProviderId, () => Promise<ProviderUsage>> = {
  anthropic: async () => (await readClaudeUsage({})).usage,
  openai: () => readCodexUsage(undefined, undefined),
  "opencode-go": () => readOpenCodeGoUsage(undefined),
  "vercel-token-pass": () => readTokenPassUsage(undefined),
};

/** One entry per secret of each provider, in the user's order; the computer's sign-in or nothing without one. */
async function credentialReads(userId: string, providers: readonly UsageProviderId[], refresh: boolean) {
  const secrets = await db().transaction((tx) => loadUserModelSecrets(tx, userId));
  return providers.map((id) => {
    const own = secrets.filter((secret) => providerOfSecret(secret.name) === id);
    // Any secret of a provider replaces all of the computer's credentials for it, as in a run.
    if (!own.length) {
      const reader = isLocalMode() && id !== "vercel-token-pass" ? computerReader(id) : missingReader(id);
      return [{ entry: cached(`${userId}:${id}`, reader, refresh), secret: undefined }];
    }
    return own.map((secret) => ({
      entry: cached(`${userId}:${secret.id}`, secretReader(secret), refresh),
      secret: { id: secret.id, name: secret.name, label: secret.label },
    }));
  });
}

/** Resolves to null after `waitMs`, or never without it. */
function deadline(waitMs: number | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<null>((resolve) => {
    if (waitMs !== undefined) timer = setTimeout(() => resolve(null), waitMs);
  });
  return { passed, clear: () => clearTimeout(timer) };
}

/**
 * Usage of every provider in `USAGE_PROVIDERS`: what the user's runs would
 * use, one entry per secret. With `waitMs`, providers not read completely by
 * then are left out; the read goes on and a later call gets it.
 */
export async function userModelUsage(
  userId: string,
  { refresh = false, waitMs }: { refresh?: boolean; waitMs?: number } = {}
): Promise<ModelUsageList> {
  const reads = (await credentialReads(userId, USAGE_PROVIDERS, refresh)).map((provider) =>
    Promise.all(provider.map(async ({ entry, secret }) => ({ ...(await entry.usage), ...(secret && { secret }) })))
  );
  const { passed, clear } = deadline(waitMs);
  try {
    const ready = await Promise.all(reads.map((read) => Promise.race([read, passed])));
    return { providers: ready.flatMap((usages) => usages ?? []) };
  } finally {
    clear();
  }
}

/** Usage by model secret id. */
export type SecretUsage = ReadonlyMap<string, ProviderUsage>;

/**
 * Usage of each of the user's secrets for `providers`, for choosing between
 * them. After `waitMs` the last known usage has to do, and a secret
 * never read is left out.
 */
export async function userSecretUsage(
  userId: string,
  providers: readonly UsageProviderId[],
  waitMs: number
): Promise<SecretUsage> {
  const reads = (await credentialReads(userId, providers, false)).flat();
  const { passed, clear } = deadline(waitMs);
  try {
    const usages = await Promise.all(
      reads.map(async ({ entry, secret }) => {
        const usage = (await Promise.race([entry.usage.catch(() => null), passed])) ?? entry.last;
        return secret && usage ? ([[secret.id, usage]] as const) : [];
      })
    );
    return new Map(usages.flat());
  } finally {
    clear();
  }
}

const computerReader = (id: ComputerUsageProviderId): Reader => ({
  fingerprint: "computer",
  read: async () => {
    const { usage, probed } = await readComputerUsage(id);
    return { usage, freshMs: freshness(usage, probed ? PROBE_FRESH_MS : FRESH_MS) };
  },
});

const freshness = (usage: ProviderUsage, okMs: number) => (usage.state === "error" ? ERROR_FRESH_MS : okMs);

function cached(key: string, reader: Reader, refresh: boolean): Entry {
  const { entries } = cache();
  const entry = entries.get(key);
  if (entry && entry.fingerprint === reader.fingerprint) {
    const age = Date.now() - entry.at;
    if (age < (refresh ? entry.floorMs : entry.freshMs)) return entry;
  }

  const next: Entry = {
    fingerprint: reader.fingerprint,
    at: Date.now(),
    // Concurrent requests share a pending read.
    freshMs: Infinity,
    floorMs: Infinity,
    last: entry?.fingerprint === reader.fingerprint ? entry.last : null,
    usage: reader.read().then(
      ({ usage, freshMs }) => {
        next.at = Date.now();
        next.last = usage;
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
  return next;
}
