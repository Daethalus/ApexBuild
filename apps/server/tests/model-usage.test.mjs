// Model usage readers: what the backend asks Anthropic and OpenCode with a
// user's account model secrets, and how their answers become usage windows.
// Runs with plain Node against a fake `fetch`; nothing reaches the network.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CLAUDE_PROBE_MODEL,
  parseClaudeRateLimitHeaders,
  parseClaudeUsage,
  parseOpenCodeGoUsage,
  readClaudeUsage,
  readCodexUsage,
  parseTokenPassUsage,
  readOpenCodeGoUsage,
  readTokenPassUsage,
} from "@apex/runner/model-usage";

const NOW = new Date("2026-11-18T12:00:00.000Z");
const now = () => NOW;

/** A fake `fetch` answering by `METHOD path`, recording every request. */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, headers, body });
    const route = routes[`${method} ${url.origin}${url.pathname}`];
    if (!route) throw new TypeError(`fetch failed: no route for ${method} ${url}`);
    return route({ url, headers, body });
  };
  return { fetch, calls };
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const unifiedHeaders = ({ five = "0.25", seven = "0.71", fiveStatus = "allowed", sevenStatus = "allowed" } = {}) => ({
  "anthropic-ratelimit-unified-status": "allowed",
  "anthropic-ratelimit-unified-5h-status": fiveStatus,
  "anthropic-ratelimit-unified-5h-utilization": five,
  "anthropic-ratelimit-unified-5h-reset": "1795543200", // 2026-11-24T…
  "anthropic-ratelimit-unified-7d-status": sevenStatus,
  "anthropic-ratelimit-unified-7d-utilization": seven,
  "anthropic-ratelimit-unified-7d-reset": "1795629600",
});

const messageBody = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: CLAUDE_PROBE_MODEL,
  content: [{ type: "text", text: "O" }],
  stop_reason: "max_tokens",
  stop_sequence: null,
  usage: { input_tokens: 20, output_tokens: 1 },
};

const USAGE_URL = "GET https://api.anthropic.com/api/oauth/usage";
const MESSAGES_URL = "POST https://api.anthropic.com/v1/messages";
const OPENCODE_URL = "GET https://opencode.ai/zen/go/v1/usage";

test("parseClaudeUsage reads the plan's windows and skips what it doesn't know", () => {
  const windows = parseClaudeUsage({
    five_hour: { utilization: 23.4, resets_at: "2026-11-18T14:00:00.123+00:00" },
    seven_day: { utilization: 41, resets_at: "2026-11-23T09:00:00Z" },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: null, resets_at: null },
    seven_day_oauth_apps: { utilization: 3, resets_at: null },
    model_scoped: [{ display_name: "Fable", utilization: 104, resets_at: "nonsense" }, { utilization: 5 }],
    extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 6000, utilization: 120 },
    something_new: { utilization: 99 },
  });
  assert.deepEqual(windows, [
    { id: "five_hour", label: "5-hour", percent: 23, resetsAt: "2026-11-18T14:00:00.123Z", limited: false },
    { id: "seven_day", label: "Weekly", percent: 41, resetsAt: "2026-11-23T09:00:00.000Z", limited: false },
    { id: "model_scoped:Fable", label: "Weekly · Fable", percent: 100, resetsAt: null, limited: true },
    { id: "extra_usage", label: "Extra usage", percent: 100, resetsAt: null, limited: false },
  ]);
  assert.deepEqual(parseClaudeUsage({ extra_usage: { is_enabled: false, utilization: 50 } }), []);
  assert.deepEqual(parseClaudeUsage(null), []);
  assert.deepEqual(parseClaudeUsage([]), []);
});

test("parseClaudeRateLimitHeaders turns fractions and Unix seconds into windows", () => {
  const windows = parseClaudeRateLimitHeaders(new Headers(unifiedHeaders({ seven: "1.0", sevenStatus: "rejected" })));
  assert.deepEqual(windows, [
    { id: "five_hour", label: "5-hour", percent: 25, resetsAt: new Date(1795543200 * 1000).toISOString(), limited: false },
    { id: "seven_day", label: "Weekly", percent: 100, resetsAt: new Date(1795629600 * 1000).toISOString(), limited: true },
  ]);
  assert.deepEqual(parseClaudeRateLimitHeaders(new Headers({ "anthropic-ratelimit-unified-5h-utilization": "" })), []);
  assert.deepEqual(parseClaudeRateLimitHeaders(new Headers()), []);
});

test("Claude without an OAuth token: not configured, or no limits with an API key", async () => {
  const { fetch, calls } = fakeFetch({});
  const none = await readClaudeUsage({}, { fetch, now });
  assert.equal(none.usage.state, "not-configured");
  assert.equal(none.usage.provider, "anthropic");
  assert.equal(none.usage.checkedAt, NOW.toISOString());
  assert.match(none.usage.message, /Model secrets/);

  const key = await readClaudeUsage({ apiKey: "sk-ant-api03-secret" }, { fetch, now });
  assert.equal(key.usage.state, "no-limits");
  assert.equal(key.usage.plan, "API key");
  assert.deepEqual(key.usage.windows, []);
  assert.equal(calls.length, 0, "an API key alone is never sent anywhere");
});

test("Claude with a full-scope OAuth token reads /api/oauth/usage", async () => {
  const { fetch, calls } = fakeFetch({
    [USAGE_URL]: () => json(200, { five_hour: { utilization: 12, resets_at: "2026-11-18T15:00:00Z" } }),
  });
  const read = await readClaudeUsage({ oauthToken: "sk-ant-oat01-full" }, { fetch, now });
  assert.equal(read.usage.state, "ok");
  assert.equal(read.usage.plan, "Claude subscription");
  assert.equal(read.usage.windows[0].percent, 12);
  assert.equal(read.usage.message, null);
  assert.deepEqual([read.scopeDenied, read.probed], [false, false]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), "Bearer sk-ant-oat01-full");
  assert.equal(calls[0].headers.get("anthropic-beta"), "oauth-2025-04-20");
});

test("Claude with a setup-token falls back to a one-token probe's headers", async () => {
  const { fetch, calls } = fakeFetch({
    [USAGE_URL]: () =>
      json(403, {
        type: "error",
        error: { type: "permission_error", message: "OAuth token does not meet scope requirement user:profile" },
      }),
    [MESSAGES_URL]: () => json(200, messageBody, unifiedHeaders()),
  });
  const read = await readClaudeUsage({ oauthToken: "sk-ant-oat01-setup" }, { fetch, now });
  assert.equal(read.usage.state, "ok");
  assert.deepEqual(
    read.usage.windows.map((w) => [w.id, w.percent]),
    [["five_hour", 25], ["seven_day", 71]]
  );
  assert.deepEqual([read.scopeDenied, read.probed], [true, true]);

  const probe = calls.find((call) => call.method === "POST");
  assert.equal(probe.headers.get("authorization"), "Bearer sk-ant-oat01-setup");
  assert.equal(probe.headers.get("x-api-key"), null);
  assert.match(probe.headers.get("anthropic-beta"), /oauth-2025-04-20/);
  assert.equal(probe.body.model, CLAUDE_PROBE_MODEL);
  assert.equal(probe.body.max_tokens, 1);
  assert.equal(calls.length, 2, "no retries");

  // Once the endpoint is known to refuse the token, only the probe runs.
  const again = await readClaudeUsage({ oauthToken: "sk-ant-oat01-setup" }, { fetch, now, skipUsageEndpoint: true });
  assert.equal(again.usage.state, "ok");
  assert.equal(calls.length, 3);
  assert.equal(calls[2].method, "POST");
});

test("Claude at its limit: the probe's 429 still carries the windows", async () => {
  const { fetch } = fakeFetch({
    [MESSAGES_URL]: () =>
      json(
        429,
        { type: "error", error: { type: "rate_limit_error", message: "Rate limited" } },
        unifiedHeaders({ five: "1.02", fiveStatus: "rejected" })
      ),
  });
  const read = await readClaudeUsage({ oauthToken: "sk-ant-oat01-busy" }, { fetch, now, skipUsageEndpoint: true });
  assert.equal(read.usage.state, "ok");
  assert.deepEqual(read.usage.windows[0], {
    id: "five_hour",
    label: "5-hour",
    percent: 100,
    resetsAt: new Date(1795543200 * 1000).toISOString(),
    limited: true,
  });
});

test("Claude errors: a rejected token, an unreachable API, a probe without headers", async () => {
  const rejected = fakeFetch({ [USAGE_URL]: () => json(401, { error: { message: "invalid token" } }) });
  const a = await readClaudeUsage({ oauthToken: "sk-ant-oat01-old" }, { fetch: rejected.fetch, now });
  assert.equal(a.usage.state, "error");
  assert.match(a.usage.message, /claude setup-token/);
  assert.equal(rejected.calls.length, 1, "a rejected token isn't probed");

  const offline = fakeFetch({});
  const b = await readClaudeUsage({ oauthToken: "sk-ant-oat01-x" }, { fetch: offline.fetch, now });
  assert.equal(b.usage.state, "error");
  assert.match(b.usage.message, /Couldn't reach Anthropic/);
  assert.equal(b.scopeDenied, false);

  const bare = fakeFetch({
    [USAGE_URL]: () => json(500, {}),
    [MESSAGES_URL]: () => json(400, { type: "error", error: { type: "invalid_request_error", message: "Bad model" } }),
  });
  const c = await readClaudeUsage({ oauthToken: "sk-ant-oat01-y" }, { fetch: bare.fetch, now });
  assert.equal(c.usage.state, "error");
  assert.match(c.usage.message, /Bad model/);
  assert.equal(c.scopeDenied, false, "only a scope refusal is remembered");
});

test("parseOpenCodeGoUsage reads rolling, weekly and monthly", () => {
  const windows = parseOpenCodeGoUsage({
    usage: {
      rolling: { status: "ok", percent: 0, resetsAt: "2026-10-03T17:47:12.000Z" },
      weekly: { status: "ok", percent: "13", resetsAt: "2026-10-05T00:00:00.000Z" },
      monthly: { status: "rate-limited", percent: 100, resetsAt: null },
      daily: { status: "ok", percent: 1 },
    },
  });
  assert.deepEqual(windows, [
    { id: "rolling", label: "5-hour", percent: 0, resetsAt: "2026-10-03T17:47:12.000Z", limited: false },
    { id: "weekly", label: "Weekly", percent: 13, resetsAt: "2026-10-05T00:00:00.000Z", limited: false },
    { id: "monthly", label: "Monthly", percent: 100, resetsAt: null, limited: true },
  ]);
  assert.deepEqual(parseOpenCodeGoUsage({ usage: { rolling: { percent: true } } }), []);
  assert.deepEqual(parseOpenCodeGoUsage("<!doctype html>"), []);
});

test("OpenCode Go usage is read with the API key", async () => {
  const { fetch, calls } = fakeFetch({
    [OPENCODE_URL]: () =>
      json(200, { usage: { rolling: { status: "ok", percent: 42, resetsAt: "2026-11-18T16:00:00Z" } } }),
  });
  const usage = await readOpenCodeGoUsage("sk-go-secret", { fetch, now });
  assert.equal(usage.state, "ok");
  assert.equal(usage.provider, "opencode-go");
  assert.equal(usage.plan, "Go subscription");
  assert.equal(usage.windows[0].percent, 42);
  assert.equal(calls[0].headers.get("authorization"), "Bearer sk-go-secret");

  assert.equal((await readOpenCodeGoUsage(undefined, { fetch, now })).state, "not-configured");
  assert.equal(calls.length, 1);
});

test("OpenCode Go errors explain themselves", async () => {
  const cases = [
    [() => json(401, {}), /rejected the API key/],
    [() => json(403, {}), /no Go subscription/],
    [() => json(429, {}), /Try again/],
    [() => new Response("<!doctype html><title>Not found</title>", { status: 404 }), /HTTP 404/],
    [() => new Response("<!doctype html>", { status: 200, headers: { "Content-Type": "text/html" } }), /no usage in it/],
  ];
  for (const [answer, message] of cases) {
    const { fetch } = fakeFetch({ [OPENCODE_URL]: answer });
    const usage = await readOpenCodeGoUsage("sk-go", { fetch, now });
    assert.equal(usage.state, "error");
    assert.match(usage.message, message);
  }
  const offline = await readOpenCodeGoUsage("sk-go", { fetch: fakeFetch({}).fetch, now });
  assert.match(offline.message, /Couldn't reach OpenCode/);
});

const CREDITS_URL = "GET https://ai-gateway.vercel.sh/v1/credits";
// As the AI Gateway answered on 2027-01-01, with some of it used.
const credits = (pass) => ({ balance: "0", total_used: "0", ...(pass && { token_pass: pass }) });
const PASS = {
  granted: "5",
  remaining: "3.75",
  resets_at: "2027-02-01T08:00:00.000Z",
  window: { limit: "1", resets_at: null, started_at: null, used: "0" },
};

test("a Vercel Token Pass has its 5-hour window and its month", async () => {
  const { fetch, calls } = fakeFetch({ [CREDITS_URL]: () => json(200, credits(PASS)) });
  const usage = await readTokenPassUsage("vck_secret", { fetch, now });
  assert.equal(calls[0].headers.get("authorization"), "Bearer vck_secret");
  assert.deepEqual([usage.provider, usage.state, usage.plan], ["vercel-token-pass", "ok", "Token Pass"]);
  assert.deepEqual(usage.windows, [
    { id: "window", label: "5-hour", percent: 0, resetsAt: null, limited: false },
    { id: "monthly", label: "Monthly", percent: 25, resetsAt: "2027-02-01T08:00:00.000Z", limited: false },
  ]);
  // Token Pass Plus has no 5-hour window.
  const plus = parseTokenPassUsage(credits({ ...PASS, remaining: "0", window: null }));
  assert.deepEqual(plus.map(({ id, percent, limited }) => [id, percent, limited]), [["monthly", 100, true]]);
  assert.equal((await readTokenPassUsage(undefined, { fetch, now })).state, "not-configured");
  assert.equal(calls.length, 1);
});

test("a Vercel key without a pass bills credits, and errors explain themselves", async () => {
  for (const [answer, state, message] of [
    [() => json(200, credits()), "no-limits", /no Token Pass/],
    [() => json(401, {}), "error", /refused the AI Gateway key/],
    [() => json(500, {}), "error", /HTTP 500/],
    [() => json(200, { token_pass: { granted: "x" } }), "error", /no usage in it/],
    [() => new Response("<!doctype html>", { status: 200 }), "error", /no usage in it/],
  ]) {
    const { fetch } = fakeFetch({ [CREDITS_URL]: answer });
    const usage = await readTokenPassUsage("vck_secret", { fetch, now });
    assert.equal(usage.state, state);
    assert.match(usage.message, message);
  }
  const offline = await readTokenPassUsage("vck_secret", { fetch: fakeFetch({}).fetch, now });
  assert.match(offline.message, /Couldn't reach Vercel/);
});

const codexRoute = "GET https://chatgpt.com/backend-api/wham/usage";
const authJson = JSON.stringify({ tokens: { access_token: "token", account_id: "acct" } });

test("Codex scopes plan usage to the signed-in account", async () => {
  const { fetch, calls } = fakeFetch({
    [codexRoute]: () => json(200, { rate_limit: {
      primary_window: { used_percent: 17, limit_window_seconds: 18000, reset_at: NOW.getTime() / 1000 },
      secondary_window: { used_percent: 100, limit_window_seconds: 604800 },
    } }),
  });
  const usage = await readCodexUsage(authJson, undefined, { fetch, now });
  assert.equal(calls[0].headers.get("authorization"), "Bearer token");
  assert.equal(calls[0].headers.get("chatgpt-account-id"), "acct");
  assert.equal(usage.message, null);
  assert.deepEqual(usage.windows, [
    { id: "primary_window", label: "5-hour", percent: 17, resetsAt: NOW.toISOString(), limited: false },
    { id: "secondary_window", label: "Weekly", percent: 100, resetsAt: null, limited: true },
  ]);
});

test("Codex never sends API keys or malformed credentials to ChatGPT", async () => {
  const mock = fakeFetch({});
  assert.equal((await readCodexUsage(undefined, undefined, mock)).state, "not-configured");
  assert.equal((await readCodexUsage(undefined, "key", mock)).state, "no-limits");
  assert.equal((await readCodexUsage('{"OPENAI_API_KEY":"key"}', undefined, mock)).state, "no-limits");
  assert.equal((await readCodexUsage("{", undefined, mock)).state, "error");
  assert.equal(mock.calls.length, 0);
});

test("Codex handles rejected sign-ins and missing limits without exposing response data", async () => {
  for (const status of [401, 403, 429, 200]) {
    const mock = fakeFetch({ [codexRoute]: () => json(status, { detail: "private" }) });
    const usage = await readCodexUsage(authJson, undefined, mock);
    assert.equal(usage.state, "error");
    assert.doesNotMatch(JSON.stringify(usage), /private|token/);
  }
});
