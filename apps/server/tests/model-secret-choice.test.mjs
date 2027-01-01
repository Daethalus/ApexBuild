// Which of a user's model secrets a run gets when they have several for a
// provider: the order for each strategy, runs started at once, and a session
// that goes on. The plans' usage is handed in, or answered by a fake `fetch`.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

await startTestServer();
const { chooseRunSecrets, rankSecrets, usageForRun } = await import("../src/server/model-secret-choice.ts");
const { addUserModelSecret, loadUserModelSecrets, setModelSecretStrategy } = await import(
  "../src/server/model-secrets-store.ts"
);
const { userModelUsage } = await import("../src/server/model-usage-store.ts");
const { registerUser } = await import("../src/server/auth-store.ts");
const { db } = await import("../src/server/db/index.ts");

const OPUS = { id: "claude-opus-5-5", name: "Claude Opus 5.5" };
const SONNET = { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" };
const NOW = Date.parse("2026-12-28T12:00:00Z");
const at = (hours) => new Date(NOW + hours * 3_600_000).toISOString();

/** A plan whose 5-hour window is used up to `percent`. */
const plan = (percent, { id = "five_hour", resets = 2, more = [] } = {}) => ({
  state: "ok",
  windows: [{ id, label: id, percent, resetsAt: resets === null ? null : at(resets), limited: percent >= 100 }, ...more],
});
const perToken = { state: "no-limits", windows: [] };
const failed = { state: "error", windows: [] };

/** The names of `candidates` (`{ name: usage or candidate }`), best first. */
const order = (candidates, strategy = "round-robin", model = OPUS) =>
  rankSecrets(
    Object.entries(candidates).map(([name, one]) => ({ name, ...(one && "usage" in one ? one : { usage: one }) })),
    model,
    strategy,
    NOW
  ).map(({ name }) => name);

test("plans with room come first, then unknown ones, keys billed per token, and used-up plans", () => {
  const all = { full: plan(100), key: perToken, unread: null, broken: failed, open: plan(99) };
  for (const strategy of ["round-robin", "in-order"]) {
    assert.deepEqual(order(all, strategy), ["open", "unread", "broken", "key", "full"]);
  }
});

test("round robin takes the least used plan, in order the first with room", () => {
  const plans = { a: plan(60), b: plan(20), c: plan(100), d: plan(40) };
  assert.deepEqual(order(plans), ["b", "d", "a", "c"]);
  assert.deepEqual(order(plans, "in-order"), ["a", "b", "d", "c"]);
  // The first is taken again as soon as it has room.
  assert.equal(order({ a: plan(100), b: plan(20) }, "in-order")[0], "b");
  assert.equal(order({ a: plan(100, { resets: -1 }), b: plan(20) }, "in-order")[0], "a");
});

test("round robin counts the runs in progress, and takes turns between equals", () => {
  assert.equal(order({ a: { usage: plan(20), activeRuns: 3 }, b: { usage: plan(30) } })[0], "b");
  assert.equal(order({ a: { usage: plan(20), activeRuns: 1 }, b: { usage: plan(30) } })[0], "a");
  const used = (minutes) => new Date(NOW - minutes * 60_000);
  assert.deepEqual(
    order({
      a: { usage: perToken, lastUsedAt: used(1) },
      b: { usage: perToken, lastUsedAt: used(9) },
      c: { usage: perToken },
    }),
    ["c", "b", "a"]
  );
});

test("a session keeps its secret until another is much less used or it is used up", () => {
  assert.equal(order({ a: plan(10), b: { usage: plan(20), continues: true } })[0], "b");
  assert.equal(order({ a: plan(10), b: { usage: plan(30), continues: true } })[0], "a");
  assert.equal(order({ a: plan(90), b: { usage: plan(100), continues: true } })[0], "a");
  assert.equal(order({ a: plan(90), b: { usage: plan(10), continues: true } }, "in-order")[0], "a");
});

test("only the windows that limit the run's model count, and none that has reset", () => {
  const opus = { id: "seven_day_opus", label: "Weekly · Opus", percent: 100, resetsAt: at(50), limited: true };
  const plans = { a: plan(10, { more: [opus] }), b: plan(50) };
  assert.equal(order(plans, "round-robin", OPUS)[0], "b");
  assert.equal(order(plans, "round-robin", SONNET)[0], "a");
  assert.equal(order({ a: plan(100, { resets: -1 }), b: plan(5) })[0], "a");
  // Paid usage past the plan says nothing about the plan.
  const extra = { id: "extra_usage", label: "Extra usage", percent: 100, resetsAt: null, limited: false };
  assert.equal(order({ a: plan(10, { more: [extra] }), b: plan(50) })[0], "a");
});

test("when every plan is used up, the one that resets first goes first", () => {
  const weekly = { id: "seven_day", label: "Weekly", percent: 100, resetsAt: at(90), limited: true };
  assert.deepEqual(
    order({ unknown: plan(100, { resets: null }), week: plan(100, { resets: 1, more: [weekly] }), soon: plan(100, { resets: 3 }) }),
    ["soon", "week", "unknown"]
  );
});

const claude = { id: "claude-agent-sdk", name: "Claude", model: OPUS };

async function user() {
  const account = await registerUser({ email: `${randomUUID()}@example.com`, password: "test-password-123", name: "Ada" });
  return account.id ?? account.user.id;
}

/** A queued run of a new session of `userId`; `resume` continues another run's transcript. */
async function queue(userId, { runtimes = [claude], resume } = {}) {
  const sessionId = randomUUID();
  const id = `run-${randomUUID()}`;
  const assignment = { runId: id, sessionId, prompt: "", history: [], agent: { runtimes }, ...(resume && { resume }) };
  await sql`insert into sessions (id, user_id, title, kind) values (${sessionId}, ${userId}, 'Test', 'director')`;
  await sql`
    insert into runs (id, session_id, status, assignment, lease_expires_at)
    values (${id}, ${sessionId}, 'running', ${sql.json(assignment)}, now() + 300000)`;
  return { id, sessionId, assignment };
}

const choose = (run, userId, usage) => db().transaction((tx) => chooseRunSecrets(tx, run, userId, usage));

const tokens = async (userId, count) => {
  const secrets = [];
  for (let n = 1; n <= count; n++) {
    secrets.push(await addUserModelSecret(userId, { name: "CLAUDE_CODE_OAUTH_TOKEN", value: `sk-ant-oat01-${randomUUID()}` }));
    // Their order is that of their times, which are in milliseconds.
    await setTimeout(2);
  }
  return secrets.map(({ id }) => id);
};

test("ten runs started at once are shared out, or all go to the first", async () => {
  const userId = await user();
  const [a, b] = await tokens(userId, 2);
  const usage = new Map([[a, plan(10, { resets: null })], [b, plan(10, { resets: null })]]);
  const share = async () => {
    const runs = await Promise.all(Array.from({ length: 10 }, () => queue(userId)));
    const chosen = await Promise.all(runs.map((run) => choose(run, userId, usage)));
    await sql`update runs set status = 'completed' where session_id in (select id from sessions where user_id = ${userId})`;
    return [a, b].map((id) => chosen.filter(({ secretChoices }) => secretChoices[0][0].id === id).length);
  };
  assert.deepEqual(await share(), [5, 5]);
  await setModelSecretStrategy(userId, { strategy: "in-order" });
  assert.deepEqual(await share(), [10, 0]);
});

test("a session goes on with the secret its transcript was written with", async () => {
  const userId = await user();
  const [, b] = await tokens(userId, 2);
  const before = await queue(userId);
  await sql`
    insert into run_transcripts (run_id, session_id, runtime, model_secret_id, storage_key, size)
    values (${before.id}, ${before.sessionId}, 'claude-agent-sdk', ${b}, 'key', 1)`;
  const resume = { runId: before.id, runtime: "claude-agent-sdk", covered: 2 };
  for (let turn = 0; turn < 3; turn++) {
    const run = await queue(userId, { resume });
    const { secretChoices, resumeSecretId } = await choose(run, userId, new Map());
    assert.deepEqual([secretChoices[0][0].id, resumeSecretId], [b, b]);
    await sql`update runs set status = 'completed' where id = ${run.id}`;
  }
});

test("a run without a user, or without secrets, chooses nothing", async () => {
  const userId = await user();
  const run = await queue(userId);
  const nothing = { modelSecrets: {}, secretChoices: [[]], modelEndpoints: [], resumeSecretId: null };
  assert.deepEqual(await choose(run, userId, new Map()), nothing);
  assert.deepEqual(await choose(run, null, new Map()), nothing);
});

test("usage is read per secret, and for a run only when there is a choice", async (t) => {
  const userId = await user();
  const used = new Map();
  const asked = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const token = new Headers(init.headers).get("authorization").slice("Bearer ".length);
    asked.push(token);
    return Response.json({ five_hour: { utilization: used.get(token), resets_at: "2199-01-01T00:00:00Z" } });
  });
  const add = async (label, percent) => {
    const value = `sk-ant-oat01-${label}`;
    used.set(value, percent);
    return addUserModelSecret(userId, { name: "CLAUDE_CODE_OAUTH_TOKEN", value, label });
  };
  const work = await add("work", 80);
  await addUserModelSecret(userId, { name: "OPENAI_API_KEY", value: "sk-openai" });
  const run = await queue(userId);
  assert.equal((await usageForRun(run)).size, 0);
  assert.deepEqual(asked, [], "one secret: nothing to choose, nothing to wait for");

  const home = await add("home", 20);
  const usage = await usageForRun(run);
  assert.deepEqual([...usage].map(([id, { windows }]) => [id, windows[0].percent]), [[work.id, 80], [home.id, 20]]);
  assert.equal((await choose(run, userId, usage)).secretChoices[0][0].label, "home");

  const { providers } = await userModelUsage(userId);
  assert.deepEqual(
    providers.map(({ provider, state, secret }) => [provider, state, secret?.label]),
    [
      ["anthropic", "ok", "work"],
      ["anthropic", "ok", "home"],
      ["opencode-go", "not-configured", undefined],
      ["openai", "no-limits", "API key"],
      ["vercel-token-pass", "not-configured", undefined],
    ]
  );
  assert.doesNotMatch(JSON.stringify(providers), /sk-/);
  assert.equal(asked.length, 2, "the sidebar and the runs share the answers");
  assert.equal((await db().transaction((tx) => loadUserModelSecrets(tx, userId))).length, 3);
});
