// How much of their plan's limits the model providers have used, read with a
// user's model secrets for the sidebar's usage icons. Not every provider
// documents these reads, so the parsers take the fields they know and skip
// anything else instead of failing:
//
// - Claude: a subscription's OAuth token reads `GET /api/oauth/usage`, the
//   endpoint behind Claude Code's `/usage`. Tokens made with
//   `claude setup-token` lack the `user:profile` scope it needs (403), so for
//   those the windows come from the `anthropic-ratelimit-unified-*` headers of
//   a one-token Messages request instead. An API key bills per token and has
//   no plan limits.
// - OpenCode Go: `GET https://opencode.ai/zen/go/v1/usage` with the API key
//   returns the plan's 5-hour, weekly and monthly windows without using any.
//
// No `@/` imports: tests load this file with plain Node.
import Anthropic from "@anthropic-ai/sdk";

import type { ProviderUsage, UsageWindow } from "@apex/protocol/model-usage";

export type UsageOptions = {
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
};

const TIMEOUT_MS = 15_000;
const MESSAGE_LIMIT = 200;

const ANTHROPIC_API = "https://api.anthropic.com";
/** The beta that lets a Claude subscription's OAuth token call the API. */
const OAUTH_BETA = "oauth-2025-04-20";
/** The model of the header probe, which asks for a single output token. */
export const CLAUDE_PROBE_MODEL = "claude-opus-5-5";
/** OAuth tokens are issued to Claude Code, and the API serves them under its system prompt. */
const CLAUDE_CODE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";
const UNIFIED = "anthropic-ratelimit-unified";

const OPENCODE_GO_USAGE = "https://opencode.ai/zen/go/v1/usage";

const SETTINGS_HINT = "Settings → Model secrets";

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** A finite number, from a number or a numeric string. */
function numberOf(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

const clampPercent = (value: number) => Math.min(100, Math.max(0, Math.round(value)));

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

const clip = (text: string) => (text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text);

// ---------------------------------------------------------------------------
// Claude

const CLAUDE_WINDOWS: ReadonlyArray<readonly [id: string, label: string]> = [
  ["five_hour", "5-hour"],
  ["seven_day", "Weekly"],
  ["seven_day_opus", "Weekly · Opus"],
  ["seven_day_sonnet", "Weekly · Sonnet"],
];

/** The windows in a `GET /api/oauth/usage` answer, where utilization is a percentage. */
export function parseClaudeUsage(body: unknown): UsageWindow[] {
  const data = record(body);
  if (!data) return [];
  const windows: UsageWindow[] = [];
  const add = (id: string, label: string, value: unknown, { canLimit = true } = {}) => {
    const window = record(value);
    const used = numberOf(window?.utilization);
    if (!window || used === null || windows.some((w) => w.label === label)) return;
    windows.push({
      id,
      label,
      percent: clampPercent(used),
      resetsAt: isoOrNull(window.resets_at),
      limited: canLimit && used >= 100,
    });
  };
  for (const [id, label] of CLAUDE_WINDOWS) add(id, label, data[id]);
  if (Array.isArray(data.model_scoped)) {
    for (const entry of data.model_scoped) {
      const name = record(entry)?.display_name;
      if (typeof name === "string" && name.trim()) {
        add(`model_scoped:${name.trim()}`, `Weekly · ${name.trim()}`, entry);
      }
    }
  }
  // Paid usage past the plan's limits, against a monthly spend cap. Using it
  // up doesn't stop requests while the plan's own windows have room.
  const extra = record(data.extra_usage);
  if (extra?.is_enabled === true) add("extra_usage", "Extra usage", extra, { canLimit: false });
  return windows;
}

const HEADER_WINDOWS = [
  ["5h", "five_hour", "5-hour"],
  ["7d", "seven_day", "Weekly"],
] as const;

/**
 * The windows in the `anthropic-ratelimit-unified-*` headers of a Messages
 * response, where utilization is a fraction and resets are Unix seconds.
 */
export function parseClaudeRateLimitHeaders(headers: Headers): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const [claim, id, label] of HEADER_WINDOWS) {
    const fraction = numberOf(headers.get(`${UNIFIED}-${claim}-utilization`));
    if (fraction === null) continue;
    const reset = numberOf(headers.get(`${UNIFIED}-${claim}-reset`));
    const status = headers.get(`${UNIFIED}-${claim}-status`);
    windows.push({
      id,
      label,
      percent: clampPercent(fraction * 100),
      resetsAt: reset && reset > 0 ? new Date(reset * 1000).toISOString() : null,
      limited: status === "rejected" || fraction >= 1,
    });
  }
  return windows;
}

export type ClaudeCredentials = {
  /** `CLAUDE_CODE_OAUTH_TOKEN`: a Claude subscription. */
  oauthToken?: string;
  /** `ANTHROPIC_API_KEY`: billed per token. */
  apiKey?: string;
};

export type ClaudeUsageRead = {
  usage: ProviderUsage;
  /** `/api/oauth/usage` refused the token's scope; skip it for this token next time. */
  scopeDenied: boolean;
  /** The answer came from a Messages request, which counts (a little) against the plan. */
  probed: boolean;
};

type EndpointAnswer =
  | { kind: "ok"; windows: UsageWindow[] }
  | { kind: "rejected" }
  | { kind: "forbidden"; scope: boolean }
  | { kind: "unavailable" };

async function claudeUsageEndpoint(token: string, fetcher: typeof globalThis.fetch): Promise<EndpointAnswer> {
  let response: Response;
  try {
    response = await fetcher(`${ANTHROPIC_API}/api/oauth/usage`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "anthropic-beta": OAUTH_BETA,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { kind: "unavailable" };
  }
  if (response.status === 401) return { kind: "rejected" };
  if (response.status === 403) {
    const text = await response.text().catch(() => "");
    return { kind: "forbidden", scope: /scope/i.test(text) };
  }
  if (!response.ok) return { kind: "unavailable" };
  const body = await response.json().catch(() => null);
  return record(body) ? { kind: "ok", windows: parseClaudeUsage(body) } : { kind: "unavailable" };
}

type ProbeAnswer = { windows: UsageWindow[]; status: number | null; detail: string | null };

/** A one-token Messages request, for the rate-limit headers on its response (or its error). */
async function probeClaudeHeaders(token: string, options: UsageOptions): Promise<ProbeAnswer> {
  const client = new Anthropic({
    authToken: token,
    defaultHeaders: { "anthropic-beta": OAUTH_BETA },
    fetch: options.fetch,
    maxRetries: 0,
    timeout: TIMEOUT_MS,
  });
  try {
    const { response } = await client.messages
      .create({
        model: CLAUDE_PROBE_MODEL,
        max_tokens: 1,
        system: CLAUDE_CODE_SYSTEM,
        messages: [{ role: "user", content: "Reply with OK." }],
        output_config: { effort: "low" },
      })
      .withResponse();
    return { windows: parseClaudeRateLimitHeaders(response.headers), status: response.status, detail: null };
  } catch (err) {
    if (err instanceof Anthropic.APIError) {
      return {
        windows: err.headers ? parseClaudeRateLimitHeaders(err.headers) : [],
        status: err.status ?? null,
        detail: err.apiMessage ?? null,
      };
    }
    return { windows: [], status: null, detail: null };
  }
}

const REJECTED_TOKEN = `Anthropic rejected the Claude Code OAuth token. Create a new one with \`claude setup-token\` and replace it in ${SETTINGS_HINT}.`;

/**
 * The user's Claude plan usage. With an OAuth token, the subscription's
 * windows; with only an API key, `no-limits`. Never throws.
 */
export async function readClaudeUsage(
  { oauthToken, apiKey }: ClaudeCredentials,
  options: UsageOptions & { skipUsageEndpoint?: boolean } = {}
): Promise<ClaudeUsageRead> {
  const now = options.now ?? (() => new Date());
  const result = (fields: Pick<ProviderUsage, "state"> & Partial<ProviderUsage>): ProviderUsage => ({
    provider: "anthropic",
    name: "Claude",
    plan: null,
    windows: [],
    message: null,
    checkedAt: now().toISOString(),
    ...fields,
  });

  if (!oauthToken) {
    const usage = apiKey
      ? result({
          state: "no-limits",
          plan: "API key",
          message: "Runs bill your Anthropic API account per token, so there are no plan limits to show.",
        })
      : result({
          state: "not-configured",
          message: `You have no Claude Code OAuth token. Add one in ${SETTINGS_HINT} to see your subscription's limits.`,
        });
    return { usage, scopeDenied: false, probed: false };
  }

  const plan = "Claude subscription";
  // Claude Code and Pi both prefer the API key, so runs don't touch the plan.
  const note = apiKey ? "Your runs use your API key while one is set, so they don't count against these limits." : null;
  let scopeDenied = false;

  if (!options.skipUsageEndpoint) {
    const answer = await claudeUsageEndpoint(oauthToken, options.fetch ?? globalThis.fetch);
    if (answer.kind === "ok") {
      const usage = result({
        state: "ok",
        plan,
        windows: answer.windows,
        message: answer.windows.length ? note : "Anthropic reported no usage limits for this plan.",
      });
      return { usage, scopeDenied, probed: false };
    }
    if (answer.kind === "rejected") {
      return { usage: result({ state: "error", plan, message: REJECTED_TOKEN }), scopeDenied, probed: false };
    }
    scopeDenied = answer.kind === "forbidden" && answer.scope;
  }

  const probe = await probeClaudeHeaders(oauthToken, options);
  if (probe.windows.length) {
    return { usage: result({ state: "ok", plan, windows: probe.windows, message: note }), scopeDenied, probed: true };
  }
  let message: string;
  if (probe.status === 401) message = REJECTED_TOKEN;
  else if (probe.status === null) message = "Couldn't reach Anthropic to read the usage. Try again later.";
  else if (probe.detail) message = clip(`Anthropic didn't report usage for this token: ${probe.detail}`);
  else message = `Anthropic didn't report usage for this token (HTTP ${probe.status}).`;
  return { usage: result({ state: "error", plan, message }), scopeDenied, probed: true };
}

// ---------------------------------------------------------------------------
// OpenCode Go

const OPENCODE_WINDOWS: ReadonlyArray<readonly [id: string, label: string]> = [
  ["rolling", "5-hour"],
  ["weekly", "Weekly"],
  ["monthly", "Monthly"],
];

/** The windows in a `GET /zen/go/v1/usage` answer: `{ usage: { rolling, weekly, monthly } }`. */
export function parseOpenCodeGoUsage(body: unknown): UsageWindow[] {
  const usage = record(record(body)?.usage);
  if (!usage) return [];
  const windows: UsageWindow[] = [];
  for (const [id, label] of OPENCODE_WINDOWS) {
    const window = record(usage[id]);
    const used = numberOf(window?.percent);
    if (!window || used === null) continue;
    const status = typeof window.status === "string" ? window.status : "ok";
    windows.push({
      id,
      label,
      percent: clampPercent(used),
      resetsAt: isoOrNull(window.resetsAt),
      limited: status !== "ok" || used >= 100,
    });
  }
  return windows;
}

/** The user's OpenCode Go plan usage. Never throws. */
export async function readOpenCodeGoUsage(
  apiKey: string | undefined,
  options: UsageOptions = {}
): Promise<ProviderUsage> {
  const now = options.now ?? (() => new Date());
  const result = (fields: Pick<ProviderUsage, "state"> & Partial<ProviderUsage>): ProviderUsage => ({
    provider: "opencode-go",
    name: "OpenCode Go",
    plan: null,
    windows: [],
    message: null,
    checkedAt: now().toISOString(),
    ...fields,
  });

  if (!apiKey) {
    return result({
      state: "not-configured",
      message: `You have no OpenCode Go API key. Add one in ${SETTINGS_HINT} to see your plan's limits.`,
    });
  }
  const plan = "Go subscription";
  const failed = (message: string) => result({ state: "error", plan, message });

  let response: Response;
  try {
    response = await (options.fetch ?? globalThis.fetch)(OPENCODE_GO_USAGE, {
      headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return failed("Couldn't reach OpenCode to read the usage. Try again later.");
  }
  if (response.status === 401) {
    return failed(`OpenCode rejected the API key. Replace it in ${SETTINGS_HINT}.`);
  }
  if (response.status === 403) {
    return failed("OpenCode refused the key. Its OpenCode workspace may have no Go subscription.");
  }
  if (response.status === 429) {
    return failed("OpenCode is limiting how often usage can be read. Try again in a few minutes.");
  }
  if (!response.ok) return failed(`OpenCode didn't return the usage (HTTP ${response.status}).`);

  const windows = parseOpenCodeGoUsage(await response.json().catch(() => null));
  if (!windows.length) {
    return failed("OpenCode's answer had no usage in it. Its usage API may have changed.");
  }
  return result({ state: "ok", plan, windows });
}

// Codex reports the window duration in seconds. A weekly limit can be
// primary on plans without a shorter window.
export function parseCodexUsage(body: unknown): UsageWindow[] {
  const limits = record(record(body)?.rate_limit);
  const windows: UsageWindow[] = [];
  for (const id of ["primary_window", "secondary_window"]) {
    const window = record(limits?.[id]);
    const used = numberOf(window?.used_percent);
    if (used === null) continue;
    const seconds = numberOf(window?.limit_window_seconds);
    const reset = numberOf(window?.reset_at);
    const label = seconds === 604800 ? "Weekly"
      : seconds && seconds > 0 && seconds % 3600 === 0 ? `${seconds / 3600}-hour`
      : id === "primary_window" ? "Primary" : "Secondary";
    windows.push({
      id,
      label,
      percent: clampPercent(used),
      resetsAt: reset && reset > 0 && reset <= 8.64e12 ? new Date(reset * 1000).toISOString() : null,
      limited: used >= 100,
    });
  }
  return windows;
}

/** Read only the current sign-in. Token rotation belongs to the Codex runtime. */
export async function readCodexUsage(
  authJson: string | undefined,
  apiKey: string | undefined,
  options: UsageOptions = {}
): Promise<ProviderUsage> {
  const result = (state: ProviderUsage["state"], message: string | null, windows: UsageWindow[] = []): ProviderUsage => ({
    provider: "openai",
    name: "Codex",
    state,
    plan: state === "no-limits" ? "API key" : state === "not-configured" ? null : "ChatGPT plan",
    windows,
    message,
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
  });
  const signIn = `Update the ChatGPT sign-in in ${SETTINGS_HINT} using a fresh Codex auth.json.`;
  let auth;
  try {
    auth = authJson ? record(JSON.parse(authJson)) : null;
  } catch {
    return result("error", signIn);
  }
  const tokens = record(auth?.tokens);
  const token = tokens?.access_token;
  if (typeof token !== "string" || !token.trim()) {
    if (apiKey || auth?.OPENAI_API_KEY) {
      return result("no-limits", "OpenAI API keys bill per token, so there are no ChatGPT plan limits to show.");
    }
    return authJson ? result("error", signIn)
      : result("not-configured", `Add a ChatGPT sign-in in ${SETTINGS_HINT} to see Codex limits.`);
  }

  const account = tokens?.account_id;
  let response: Response;
  try {
    response = await (options.fetch ?? globalThis.fetch)("https://chatgpt.com/backend-api/wham/usage", {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        ...(typeof account === "string" && account ? { "ChatGPT-Account-Id": account } : {}),
      },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return result("error", "Couldn't reach OpenAI to read Codex usage. Try again later.");
  }
  if (response.status === 401 || response.status === 403) return result("error", signIn);
  if (!response.ok) return result("error", `OpenAI didn't return Codex usage (HTTP ${response.status}).`);
  const windows = parseCodexUsage(await response.json().catch(() => null));
  if (!windows.length) return result("error", "OpenAI reported no Codex usage windows for this plan.");
  const note = apiKey ? "Your Codex runs use your API key and don't count against these limits." : null;
  return result("ok", note, windows);
}
