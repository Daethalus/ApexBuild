// How much of their plan's limits the model providers have used, for the
// sidebar's usage icons. The server calls these with a user's model secrets,
// the runner's `model-usage` job (`computer-usage.ts`) with the computer's own
// sign-ins; only the advice in the messages differs. Not every provider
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
// - Vercel Token Pass: `GET /credits` of the AI Gateway has the pass's month and
//   5-hour window in `token_pass`, which Vercel's docs don't mention.
import Anthropic from "@anthropic-ai/sdk";

import { MODEL_SERVICES } from "@apex/protocol/model-endpoints";
import type { ProviderUsage, UsageSource, UsageWindow } from "@apex/protocol/model-usage";

export type UsageOptions = {
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  /** Whose credential it is: the account's model secret (the default) or the computer's own. */
  source?: UsageSource;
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

/** What to do about a missing or refused credential, by where it is kept. */
const ADVICE = {
  secret: {
    claudeMissing: `You have no Claude Code OAuth token. Add one in ${SETTINGS_HINT} to see your subscription's limits.`,
    claudeRejected: `Anthropic rejected the Claude Code OAuth token. Create a new one with \`claude setup-token\` and replace it in ${SETTINGS_HINT}.`,
    openCodeMissing: `You have no OpenCode Go API key. Add one in ${SETTINGS_HINT} to see your plan's limits.`,
    openCodeRejected: `OpenCode rejected the API key. Replace it in ${SETTINGS_HINT}.`,
    codexMissing: `Add a ChatGPT sign-in in ${SETTINGS_HINT} to see Codex limits.`,
    codexRejected: `Update the ChatGPT sign-in in ${SETTINGS_HINT} using a fresh Codex auth.json.`,
  },
  computer: {
    claudeMissing: `Claude Code isn't signed in on this computer, or its sign-in has expired. Run \`claude\` in a terminal and sign in to see your subscription's limits, or add a token in ${SETTINGS_HINT}.`,
    claudeRejected: `Anthropic rejected the CLAUDE_CODE_OAUTH_TOKEN in this computer's environment. Create a new one with \`claude setup-token\`, or add it in ${SETTINGS_HINT}.`,
    openCodeMissing: `This computer has no OpenCode Go key. Start \`pi\` and use \`/login\`, or set OPENCODE_API_KEY, to see your plan's limits. Or add the key in ${SETTINGS_HINT}.`,
    openCodeRejected: `OpenCode rejected this computer's key. Replace it with \`/login\` in \`pi\` or in OPENCODE_API_KEY, or add one in ${SETTINGS_HINT}.`,
    codexMissing: `Codex isn't signed in on this computer. Run \`codex login\` in a terminal to see your ChatGPT plan's limits, or add a ChatGPT sign-in in ${SETTINGS_HINT}.`,
    codexRejected: `OpenAI refused this computer's Codex sign-in. Codex renews it when it runs: use \`codex\` once, then check again. If that doesn't help, run \`codex login\`, or add a ChatGPT sign-in in ${SETTINGS_HINT}.`,
  },
} as const satisfies Record<UsageSource, Record<string, string>>;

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

/** One of them, or neither: a run signs in with a single credential. */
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

type UsageFields = Pick<ProviderUsage, "state"> & Partial<ProviderUsage>;

const claudeUsage = (fields: UsageFields, { now, source = "secret" }: UsageOptions): ProviderUsage => ({
  provider: "anthropic",
  name: "Claude",
  plan: null,
  windows: [],
  message: null,
  checkedAt: (now ?? (() => new Date()))().toISOString(),
  source,
  ...fields,
});

const CLAUDE_BILLED: UsageFields = {
  state: "no-limits",
  plan: "API key",
  message: "Runs bill your Anthropic API account per token, so there are no plan limits to show.",
};

/**
 * The plan usage behind the computer's own Claude Code sign-in, from what
 * Claude Code answered (`ClaudePlanAnswer` in `@apex/agent-claude-sdk`). The
 * SDK calls that API experimental, so nothing about its shape is taken for
 * granted. `null`: this Claude Code has no such API.
 */
export function claudePlanUsage(
  answer: { usage: unknown; account: unknown } | null,
  options: Pick<UsageOptions, "now"> = {}
): ProviderUsage {
  const result = (fields: UsageFields) => claudeUsage(fields, { ...options, source: "computer" });
  const failed = (message: string) => result({ state: "error", plan: "Claude subscription", message });
  const usage = record(answer?.usage);
  const account = record(answer?.account);
  if (!usage || !("rate_limits" in usage)) {
    return failed("This version of Claude Code doesn't report the plan's limits in a way ApexBuild knows. Your runs still work.");
  }
  const windows = parseClaudeUsage(usage.rate_limits);
  if (windows.length) return result({ state: "ok", plan: "Claude subscription", windows });
  if (typeof usage.subscription_type !== "string") {
    const has = (name: string) => typeof account?.[name] === "string" && account[name] !== "none";
    // A key made by `claude` for a Console account, or another provider.
    if (has("apiKeySource") || has("tokenSource")) return result(CLAUDE_BILLED);
    return result({ state: "not-configured", message: ADVICE.computer.claudeMissing });
  }
  if (usage.rate_limits_available === false) {
    return failed("This computer's Claude Code sign-in may not read the plan's limits. Run `claude` in a terminal and use `/login` to sign in again.");
  }
  if (record(usage.rate_limits)) {
    return result({ state: "ok", plan: "Claude subscription", message: "Anthropic reported no usage limits for this plan." });
  }
  return failed("Claude Code couldn't read the limits from Anthropic. Try again later; if it stays like this, run `claude` in a terminal and use `/login` to sign in again.");
}

/**
 * The user's Claude plan usage. With an OAuth token, the subscription's
 * windows; with only an API key, `no-limits`. Never throws.
 */
export async function readClaudeUsage(
  { oauthToken, apiKey }: ClaudeCredentials,
  options: UsageOptions & { skipUsageEndpoint?: boolean } = {}
): Promise<ClaudeUsageRead> {
  const advice = ADVICE[options.source ?? "secret"];
  const result = (fields: UsageFields) => claudeUsage(fields, options);

  if (!oauthToken) {
    const usage = apiKey
      ? result(CLAUDE_BILLED)
      : result({
          state: "not-configured",
          message: advice.claudeMissing,
        });
    return { usage, scopeDenied: false, probed: false };
  }

  const plan = "Claude subscription";
  let scopeDenied = false;

  if (!options.skipUsageEndpoint) {
    const answer = await claudeUsageEndpoint(oauthToken, options.fetch ?? globalThis.fetch);
    if (answer.kind === "ok") {
      const usage = result({
        state: "ok",
        plan,
        windows: answer.windows,
        message: answer.windows.length ? null : "Anthropic reported no usage limits for this plan.",
      });
      return { usage, scopeDenied, probed: false };
    }
    if (answer.kind === "rejected") {
      return { usage: result({ state: "error", plan, message: advice.claudeRejected }), scopeDenied, probed: false };
    }
    scopeDenied = answer.kind === "forbidden" && answer.scope;
  }

  const probe = await probeClaudeHeaders(oauthToken, options);
  if (probe.windows.length) {
    return { usage: result({ state: "ok", plan, windows: probe.windows }), scopeDenied, probed: true };
  }
  let message: string;
  if (probe.status === 401) message = advice.claudeRejected;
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
  const source = options.source ?? "secret";
  const advice = ADVICE[source];
  const result = (fields: UsageFields): ProviderUsage => ({
    provider: "opencode-go",
    name: "OpenCode Go",
    plan: null,
    windows: [],
    message: null,
    checkedAt: now().toISOString(),
    source,
    ...fields,
  });

  if (!apiKey) {
    return result({
      state: "not-configured",
      message: advice.openCodeMissing,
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
    return failed(advice.openCodeRejected);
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

// ---------------------------------------------------------------------------
// Vercel Token Pass

/**
 * The windows in a `GET /credits` answer, whose amounts are dollars as strings:
 * `{ token_pass: { granted, remaining, resets_at, window: { limit, used, resets_at } } }`.
 * Token Pass Plus has no 5-hour window. Null when the team has no pass.
 */
export function parseTokenPassUsage(body: unknown): UsageWindow[] | null {
  const pass = record(record(body)?.token_pass);
  if (!pass) return null;
  const windows: UsageWindow[] = [];
  const add = (id: string, label: string, used: number | null, limit: number | null, resetsAt: unknown) => {
    if (used === null || limit === null || limit <= 0) return;
    windows.push({
      id,
      label,
      percent: clampPercent((used / limit) * 100),
      resetsAt: isoOrNull(resetsAt),
      limited: used >= limit,
    });
  };
  const window = record(pass.window);
  add("window", "5-hour", numberOf(window?.used), numberOf(window?.limit), window?.resets_at);
  const granted = numberOf(pass.granted);
  const remaining = numberOf(pass.remaining);
  add("monthly", "Monthly", granted === null || remaining === null ? null : granted - remaining, granted, pass.resets_at);
  return windows;
}

/** The usage of the Vercel Token Pass of the key's team. Never throws. */
export async function readTokenPassUsage(
  apiKey: string | undefined,
  options: Omit<UsageOptions, "source"> = {}
): Promise<ProviderUsage> {
  const service = MODEL_SERVICES["vercel-token-pass"];
  const result = (fields: UsageFields): ProviderUsage => ({
    provider: "vercel-token-pass",
    name: service.name,
    plan: null,
    windows: [],
    message: null,
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
    source: "secret",
    ...fields,
  });
  if (!apiKey) {
    return result({
      state: "not-configured",
      message: `You have no Vercel AI Gateway key. Add one in ${SETTINGS_HINT} to see your pass's limits.`,
    });
  }
  const plan = "Token Pass";
  const failed = (message: string) => result({ state: "error", plan, message });

  let response: Response;
  try {
    response = await (options.fetch ?? globalThis.fetch)(`${service.baseUrl}/credits`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return failed("Couldn't reach Vercel to read the usage. Try again later.");
  }
  if (response.status === 401 || response.status === 403) {
    return failed(`Vercel refused the AI Gateway key. Replace it in ${SETTINGS_HINT}.`);
  }
  if (!response.ok) return failed(`Vercel didn't return the usage (HTTP ${response.status}).`);
  const body = record(await response.json().catch(() => null));
  const windows = parseTokenPassUsage(body);
  if (windows?.length) return result({ state: "ok", plan, windows });
  if (body && !windows && "balance" in body) {
    return result({
      state: "no-limits",
      plan: "AI Gateway credits",
      message: "This key's Vercel team has no Token Pass, so runs are billed to its AI Gateway credits.",
    });
  }
  return failed("Vercel's answer had no usage in it. Its usage API may have changed.");
}

// ---------------------------------------------------------------------------
// Codex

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
  const source = options.source ?? "secret";
  const advice = ADVICE[source];
  const result = (state: ProviderUsage["state"], message: string | null, windows: UsageWindow[] = []): ProviderUsage => ({
    provider: "openai",
    name: "Codex",
    state,
    plan: state === "no-limits" ? "API key" : state === "not-configured" ? null : "ChatGPT plan",
    windows,
    message,
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
    source,
  });
  const signIn = advice.codexRejected;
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
      : result("not-configured", advice.codexMissing);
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
  return result("ok", null, windows);
}
