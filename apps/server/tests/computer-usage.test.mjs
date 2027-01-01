// Plan limits of the computer's own sign-ins (`local` mode): the real server,
// runner job and Claude Code, with made-up sign-ins in a temporary home and
// fake providers. No request leaves this computer.
import { cleanups } from "./helpers/env.ts";
import { fakeProviders } from "./helpers/fake-providers.mjs";
import { startTestServer } from "./helpers/server.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";

const skip = (() => {
  if (process.platform === "win32") return "openssl and POSIX processes";
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return false;
  } catch {
    return "openssl isn't installed";
  }
})();
const options = { skip, timeout: 120_000 };

const CLAUDE_USAGE = "api.anthropic.com/api/oauth/usage";
const CLAUDE_TOKEN = "platform.claude.com/v1/oauth/token";
const CODEX_USAGE = "chatgpt.com/backend-api/wham/usage";
const GO_USAGE = "opencode.ai/zen/go/v1/usage";
const RESET = "2027-01-03T00:00:00.000Z";

const good = () => ({
  [CLAUDE_USAGE]: () => [200, { five_hour: { utilization: 42, resets_at: RESET }, seven_day: { utilization: 13, resets_at: RESET } }],
  [CLAUDE_TOKEN]: () => [
    200,
    { access_token: "canary-claude-new", refresh_token: "canary-claude-rotated", expires_in: 28800, scope: "user:inference user:profile", token_type: "Bearer" },
  ],
  [CODEX_USAGE]: () => [200, { rate_limit: { primary_window: { used_percent: 61, limit_window_seconds: 18000, reset_at: 1798934400 } } }],
  [GO_USAGE]: () => [200, { usage: { rolling: { percent: 7, status: "ok", resetsAt: RESET } } }],
});

const home = homedir(); // a temporary one: helpers/env.ts
const write = (name, value) => {
  const file = path.join(home, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
};
const signInClaude = (oauth = {}) =>
  write(".claude/.credentials.json", {
    claudeAiOauth: {
      accessToken: "canary-claude-access",
      refreshToken: "canary-claude-refresh",
      expiresAt: Date.now() + 3_600_000,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: "max",
      ...oauth,
    },
  });
const signInCodex = () =>
  write(".codex/auth.json", {
    auth_mode: "chatgpt",
    tokens: { access_token: "canary-codex-access", refresh_token: "canary-codex-refresh", account_id: "made-up-account" },
  });
const signInPi = (key = "canary-pi-key", provider = "opencode-go") =>
  write(".pi/agent/auth.json", { [provider]: { type: "api_key", key } });

let fake;
let baseUrl;
let cookie;
let userId;
let userModelUsage;
let readComputerUsage;
const logged = [];
const CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_ACCESS_TOKEN", "OPENCODE_API_KEY"];

if (!skip) {
  fake = await fakeProviders(good());
  Object.assign(process.env, fake.env, { APEX_MODE: "local", APEX_LAUNCH_TOKEN: "launch-token" });
  fake.redirectHere();
  for (const name of ["log", "error"]) {
    const real = console[name];
    console[name] = (...args) => (logged.push(args.map(String).join(" ")), real(...args));
  }
  ({ baseUrl } = await startTestServer({ empty: true }));
  cleanups.push(() => fake.close());
  const signIn = await fetch(`${baseUrl}/api/auth/local?token=launch-token`, { redirect: "manual" });
  cookie = signIn.headers.getSetCookie()[0].split(";")[0];
  userId = (await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).json()).user.id;
  ({ userModelUsage } = await import("../src/server/model-usage-store.ts"));
  ({ readComputerUsage } = await import("../src/server/computer-usage.ts"));
}

beforeEach(() => {
  if (skip) return;
  for (const name of [".claude", ".claude.json", ".codex", ".pi"]) rmSync(path.join(home, name), { recursive: true, force: true });
  for (const name of CREDENTIALS) delete process.env[name];
  for (const name of Object.keys(fake.answers)) delete fake.answers[name];
  Object.assign(fake.answers, good());
  fake.requests.length = 0;
  logged.length = 0;
  globalThis.__apexModelUsage = undefined;
});

const api = async (route, init = {}) => {
  const response = await fetch(`${baseUrl}/api${route}`, {
    ...init,
    headers: { cookie, "content-type": "application/json" },
  });
  const text = await response.text();
  assert.ok(response.ok, `${route}: ${response.status}`);
  assert.doesNotMatch(text, /canary/, "no answer has a credential");
  assert.doesNotMatch(logged.join("\n"), /canary/, "no log line has one");
  return text ? JSON.parse(text) : undefined;
};
/** Each provider's usage, by its short name. */
const SHORT = { anthropic: "claude", openai: "codex", "opencode-go": "go", "vercel-token-pass": "vercel" };
const usage = async (query = "") => {
  const { providers } = await api(`/account/model-usage${query}`);
  return Object.fromEntries(providers.map((one) => [SHORT[one.provider], one]));
};
const windows = (one) => one.windows.map(({ label, percent }) => `${label} ${percent}`);
const asked = (name) => fake.requests.filter((request) => request.name.endsWith(name));
const folders = () => readdirSync(tmpdir()).filter((name) => name.startsWith("apex-usage-"));
/** The processes still working in a usage folder (Linux). */
const processes = () =>
  !existsSync("/proc/self")
    ? []
    : readdirSync("/proc").filter((pid) => {
        try {
          return /^\d+$/.test(pid) && readlinkSync(`/proc/${pid}/cwd`).includes("apex-usage-");
        } catch {
          return false;
        }
      });

test("signed in: each provider's limits, without a message to a model or a session left behind", options, async () => {
  signInClaude();
  signInCodex();
  signInPi();
  const { claude, codex, go } = await usage();
  assert.deepEqual(windows(claude), ["5-hour 42", "Weekly 13"]);
  assert.deepEqual(windows(codex), ["5-hour 61"]);
  assert.deepEqual(windows(go), ["5-hour 7"]);
  for (const one of [claude, codex, go]) assert.deepEqual([one.state, one.source, one.message], ["ok", "computer", null]);

  assert.equal(asked(CLAUDE_USAGE)[0].auth, "Bearer canary-claude-access");
  assert.deepEqual([asked(CODEX_USAGE)[0].auth, asked(CODEX_USAGE)[0].account], ["Bearer canary-codex-access", "made-up-account"]);
  assert.equal(asked(GO_USAGE)[0].auth, "Bearer canary-pi-key");
  assert.deepEqual(asked("").filter(({ name }) => /messages|responses|completions|event_logging/.test(name)), []);
  // Projects hold the transcripts, sessions a file per running Claude Code, which makes both folders.
  const projects = path.join(home, ".claude/projects");
  assert.deepEqual(existsSync(projects) ? readdirSync(projects) : [], []);
  const sessions = path.join(home, ".claude/sessions");
  assert.deepEqual(existsSync(sessions) ? readdirSync(sessions) : [], []);
  assert.deepEqual([folders(), processes()], [[], []]);
});

test("signed out: how to sign in on this computer, and the model secret as the other way", options, async () => {
  const { claude, codex, go } = await usage();
  for (const one of [claude, codex, go]) {
    assert.deepEqual([one.state, one.source], ["not-configured", "computer"]);
    assert.match(one.message, /this computer/i);
    assert.match(one.message, /Settings → Model secrets/);
  }
  assert.match(claude.message, /`claude`/);
  assert.match(codex.message, /`codex login`/);
  assert.match(go.message, /`\/login`.*OPENCODE_API_KEY/);
  assert.deepEqual(asked("usage"), []);
});

test("signing in shows at once with a refresh; good answers are kept and shared", options, async () => {
  assert.equal((await usage()).codex.state, "not-configured");
  signInCodex();
  assert.equal((await usage()).codex.state, "not-configured", "kept for a poll");
  const before = fake.started().length;
  const [one, two] = await Promise.all([usage("?refresh=1"), usage("?refresh=1")]);
  assert.deepEqual([one.codex.state, two.codex.state], ["ok", "ok"]);
  await usage("?refresh=1");
  const jobs = fake.started().slice(before);
  assert.equal(jobs.filter((job) => job === "model-usage openai").length, 1, "one read for all");
});

test("expired: Claude Code renews its own, a refused sign-in says what to do", options, async () => {
  signInClaude({ expiresAt: Date.now() - 1000 });
  signInCodex();
  signInPi();
  fake.answers[CODEX_USAGE] = fake.answers[GO_USAGE] = () => [401, { error: "canary-echo" }];
  let { claude, codex, go } = await usage();
  assert.deepEqual(windows(claude), ["5-hour 42", "Weekly 13"]);
  assert.equal(asked(CLAUDE_USAGE)[0].auth, "Bearer canary-claude-new");
  assert.equal(codex.state, "error");
  assert.match(codex.message, /use `codex` once.*`codex login`/);
  assert.equal(go.state, "error");
  assert.match(go.message, /this computer's key/);

  signInClaude({ expiresAt: Date.now() - 1000 });
  fake.answers[CLAUDE_TOKEN] = () => [400, { error: "invalid_grant" }];
  fake.answers[CLAUDE_USAGE] = () => [401, {}];
  ({ claude } = await usage("?refresh=1")); // within the floor: still the good one
  assert.equal(claude.state, "ok");
  // Claude Code repeats the limits it read within the hour when it can't read them; without those:
  rmSync(path.join(home, ".claude.json"));
  globalThis.__apexModelUsage = undefined;
  ({ claude } = await usage());
  // Claude Code calls it signed out or only has no limits, depending on what it notices first.
  assert.match(claude.state, /^(not-configured|error)$/);
  assert.match(claude.message, /[Rr]un `claude`.* sign in/);
});

test("signing out hides the limits Claude Code still remembers", options, async () => {
  signInClaude();
  assert.equal((await usage()).claude.state, "ok");
  rmSync(path.join(home, ".claude/.credentials.json"));
  globalThis.__apexModelUsage = undefined;
  assert.equal((await usage()).claude.state, "not-configured");
});

test("Claude's limits can't be read: an error, not an empty plan", options, async () => {
  signInClaude();
  fake.answers[CLAUDE_USAGE] = () => [500, {}];
  let { claude } = await usage();
  assert.deepEqual([claude.state, claude.windows], ["error", []]);
  signInClaude({ scopes: ["user:inference"] });
  ({ claude } = await usage("?refresh=1"));
  assert.equal(claude.state, "error");
  assert.match(claude.message, /`\/login`/);
});

test("an API key in the environment is billed per token, whatever else is signed in", options, async () => {
  signInClaude();
  signInCodex();
  process.env.OPENAI_API_KEY = "canary-openai-key";
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
    process.env[name] = "canary-anthropic-key";
    globalThis.__apexModelUsage = undefined;
    const { claude, codex } = await usage();
    assert.deepEqual([claude.state, codex.state], ["no-limits", "no-limits"]);
    delete process.env[name];
  }
  assert.deepEqual([...asked(CLAUDE_USAGE), ...asked(CODEX_USAGE)], []);

  delete process.env.OPENAI_API_KEY;
  process.env.CODEX_ACCESS_TOKEN = "canary-codex-token";
  globalThis.__apexModelUsage = undefined;
  assert.match((await usage()).codex.message, /CODEX_ACCESS_TOKEN/);
  assert.deepEqual(asked(CODEX_USAGE), [], "not the limits of the sign-in runs don't use");
});

test("OpenCode Go's key: Pi's login first, also as a command or a variable; never a login to Zen", options, async () => {
  process.env.OPENCODE_API_KEY = "canary-env-key";
  assert.equal((await usage()).go.state, "ok");
  signInPi("!echo canary-from-command");
  globalThis.__apexModelUsage = undefined;
  await usage();
  signInPi("$OPENCODE_API_KEY");
  globalThis.__apexModelUsage = undefined;
  await usage();
  assert.deepEqual(asked(GO_USAGE).map(({ auth }) => auth), ["Bearer canary-env-key", "Bearer canary-from-command", "Bearer canary-env-key"]);

  delete process.env.OPENCODE_API_KEY;
  for (const [broken, state] of [
    [() => signInPi("canary-zen-key", "opencode"), "not-configured"],
    [() => signInPi("!echo canary-output >&2; exit 1"), undefined],
    [() => write(".pi/agent/auth.json", '{"opencode-go": canary'), undefined],
  ]) {
    broken();
    globalThis.__apexModelUsage = undefined;
    const { go } = await usage();
    if (state) assert.equal(go.state, state);
    else assert.match(go.state, /^(error|not-configured)$/);
  }
  assert.equal(asked(GO_USAGE).length, 3);
});

test("a model secret wins over the computer's sign-in, per provider", options, async () => {
  signInCodex();
  signInPi();
  const { secret } = await api("/account/model-secrets", {
    method: "POST",
    body: JSON.stringify({ name: "OPENCODE_API_KEY", value: "canary-secret-key" }),
  });
  try {
    const { codex, go } = await usage();
    assert.deepEqual([go.state, go.source], ["ok", "secret"]);
    assert.deepEqual([codex.state, codex.source], ["ok", "computer"]);
    assert.deepEqual(asked(GO_USAGE).map(({ auth }) => auth), ["Bearer canary-secret-key"]);
    fake.answers[GO_USAGE] = () => [401, {}];
    await api(`/account/model-secrets/${secret.id}`, { method: "PATCH", body: JSON.stringify({ value: "canary-secret-other" }) });
    assert.equal((await usage()).go.message, "OpenCode rejected the API key. Replace it in Settings → Model secrets.");
  } finally {
    await api(`/account/model-secrets/${secret.id}`, { method: "DELETE" });
  }
  fake.answers[GO_USAGE] = good()[GO_USAGE];
  assert.equal((await usage()).go.source, "computer", "without it, the computer's again");
});

test("a slow provider keeps nobody waiting: the others come first, and it follows", options, async () => {
  signInCodex();
  // Never answered: the reader gives up after 15 seconds.
  fake.answers[CODEX_USAGE] = undefined;
  const all = usage();
  let ready = {};
  while (Object.keys(ready).length < 3) {
    const started = Date.now();
    ready = await usage("?partial=1");
    assert.ok(Date.now() - started < 3_000, "a partial answer doesn't wait for the read");
  }
  assert.deepEqual(Object.keys(ready).sort(), ["claude", "go", "vercel"]);
  const limits = await userModelUsage(userId, { waitMs: 10 }); // as list_agents asks
  assert.deepEqual(limits.providers.map(({ provider }) => provider), ["anthropic", "opencode-go", "vercel-token-pass"]);
  assert.match((await all).codex.message, /Couldn't reach OpenAI/);
});

test("in server mode the machine's sign-ins are never read", options, async () => {
  signInClaude();
  signInCodex();
  signInPi();
  process.env.OPENAI_API_KEY = process.env.OPENCODE_API_KEY = process.env.CLAUDE_CODE_OAUTH_TOKEN = "canary-machine";
  const before = fake.started().length;
  process.env.APEX_MODE = "server";
  try {
    const { providers } = await userModelUsage(userId, { refresh: true });
    for (const one of providers) {
      assert.deepEqual([one.state, one.source], ["not-configured", "secret"]);
      assert.doesNotMatch(one.message, /computer/);
    }
  } finally {
    process.env.APEX_MODE = "local";
  }
  assert.equal(fake.started().length, before, "no process was started");
  assert.deepEqual(fake.requests, []);
});

test("a read that takes too long is killed with everything it started", options, async () => {
  signInClaude();
  signInCodex();
  fake.answers[CLAUDE_USAGE] = fake.answers[CODEX_USAGE] = undefined;
  const reads = ["anthropic", "openai"].map((id) => readComputerUsage(id, { timeoutMs: 4_000 }));
  if (existsSync("/proc/self")) {
    while (processes().length < 3) await new Promise((resolve) => setTimeout(resolve, 20)); // two jobs and Claude Code
  }
  for (const { usage } of await Promise.all(reads)) {
    assert.equal(usage.state, "error");
    assert.match(usage.message, /took too long/);
  }
  assert.deepEqual([folders(), processes()], [[], []]);
  assert.doesNotMatch(logged.join("\n"), /canary/);
});
