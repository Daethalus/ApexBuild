// What a session's runs used: every run keeps its own numbers, so a new
// message adds to the session's instead of replacing them, and so do its
// subagents', each attempt included.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { worldOf } from "./helpers/world.mjs";
import { applySessionEvent } from "../src/lib/sessions/reducer.ts";

const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });
const { call, signUp, makeWorkspace } = worldOf(baseUrl);

const user = await signUp();
const workspace = await makeWorkspace(user);
await call(`${workspace.base}/agents`, {
  method: "POST",
  headers: user.headers,
  body: { name: "W", role: "worker", instructions: "x", runtimes: [{ runtime: "scripted", model: "scripted" }] },
  status: 201,
});

async function createSession() {
  const { data } = await call("/sessions", {
    method: "POST",
    body: { workspace: workspace.slug, title: `Usage ${randomUUID()}` },
    headers: user.headers,
    status: 201,
  });
  return data.session.id;
}

const send = (sessionId, ...steps) =>
  call(`/sessions/${sessionId}/runs`, {
    method: "POST",
    body: { message: JSON.stringify(steps) },
    headers: user.headers,
    status: 202,
  });

const detail = async (id) => (await call(`/sessions/${id}`, { headers: user.headers, status: 200 })).data.session;

async function waitFor(id, done) {
  for (let i = 0; ; i++) {
    const session = await detail(id);
    if (done(session)) return session;
    assert.ok(i < 300, `the session is stuck: ${JSON.stringify({ ...session, messages: undefined })}`);
    await sleep(100);
  }
}
const input = (tokens) => ({ input: tokens, cacheRead: 0, cacheWrite: 0, output: 0 });
const idle = (count) => (session) => !session.activeRun && session.runs.length === count;
const used = (runs) => runs.map(({ tokens, costUsd }) => ({ tokens, costUsd }));

test("each run of a session keeps what it used", { timeout: 60_000 }, async () => {
  const id = await createSession();
  await send(id, { usage: { tokens: input(400), costUsd: 0.1 } }, { usage: { tokens: input(1000), costUsd: 0.25 } }, { reply: "One." });
  await waitFor(id, idle(1));
  await send(id, { usage: { tokens: input(500) } }, { error: "It broke." });
  await waitFor(id, idle(2));
  await send(id, { reply: "Three." });
  const { runs, agent } = await waitFor(id, idle(3));

  assert.deepEqual(used(runs), [
    { tokens: input(1000), costUsd: 0.25 },
    { tokens: input(500), costUsd: undefined },
    { tokens: undefined, costUsd: undefined },
  ]);
  assert.deepEqual(runs.map((run) => run.status), ["completed", "failed", "completed"]);
  assert.deepEqual(agent.manager.stats, {}, "the agent's own numbers are the last run's");
  for (const run of runs) {
    assert.equal(run.trigger, "user");
    assert.equal(run.agentName, "M");
    assert.equal(run.model, "Scripted");
    assert.ok(run.createdAt <= run.startedAt && run.startedAt <= run.finishedAt, JSON.stringify(run));
  }
});

test("a stopped run keeps what it used until then", { timeout: 60_000 }, async () => {
  const id = await createSession();
  await send(id, { usage: { tokens: input(700), costUsd: 0.07 } }, { sleep: 60_000 });
  const { activeRun } = await waitFor(
    id,
    (session) => session.activeRun?.status === "running" && session.runs[0].tokens?.input === 700
  );
  await call(`/runs/${activeRun.id}/cancel`, { method: "POST", headers: user.headers });
  const { runs } = await waitFor(id, idle(1));
  assert.equal(runs[0].status, "cancelled");
  assert.deepEqual(used(runs), [{ tokens: input(700), costUsd: 0.07 }]);
  assert.ok(runs[0].startedAt && runs[0].finishedAt);
});

test("a session's snapshot says how full its context is, and how often it was summarized", { timeout: 60_000 }, async () => {
  const id = await createSession();
  const stats = {
    tokens: { input: 10, cacheRead: 900, cacheWrite: 80, output: 20 },
    context: { tokens: 1010, window: 200_000 },
    compactions: 2,
  };
  await send(id, { usage: stats }, { reply: "One." });
  const { runs } = await waitFor(id, idle(1));
  const { tokens, context, compactions } = runs[0];
  assert.deepEqual({ tokens, context, compactions }, stats);
});

test("stats that aren't well-formed are left out, like an older runner's", async () => {
  const { parseRunnerEvent } = await import("../src/server/runner-protocol.ts");
  const manager = { name: "M", model: "X", status: "running", step: "Working" };
  const statsOf = (stats) =>
    parseRunnerEvent({ seq: 1, type: "agent-updated", agent: { manager: { ...manager, stats } } }).agent.manager.stats;
  assert.deepEqual(statsOf({ tokens: "12.3k", cost: "$0.1000", elapsed: "5s" }), {});
  assert.deepEqual(statsOf({ tokens: -1, costUsd: Number.NaN }), {});
  assert.deepEqual(statsOf({ tokens: 12_345, costUsd: 0.1 }), { costUsd: 0.1 });
  assert.deepEqual(statsOf({ tokens: { input: 1, output: 2 }, context: { window: 5 }, compactions: "1" }), {});
  assert.deepEqual(statsOf({ context: { tokens: 5, window: 0 } }), { context: { tokens: 5 } });
  const whole = { tokens: input(5), costUsd: 0.1, context: { tokens: 5, window: 10 }, compactions: 1 };
  assert.deepEqual(statsOf(whole), whole);
});

test("a tool call's duration is a number of milliseconds or absent", async () => {
  const { parseRunnerEvent } = await import("../src/server/runner-protocol.ts");
  const parse = (extra) =>
    parseRunnerEvent({
      seq: 1,
      type: "tool-updated",
      messageId: "m",
      tool: { id: "t", name: "Bash", state: "output-available", input: {}, ...extra },
    });
  assert.equal(parse({ durationMs: 0 }).tool.durationMs, 0);
  assert.equal(parse({ durationMs: 2_400 }).tool.durationMs, 2_400);
  assert.ok(parse({}), "an older runner's call");
  for (const durationMs of [-1, "2.4s", null, Infinity]) assert.equal(parse({ durationMs }), null);
});

test("a session has its subagents' runs, every attempt of them", { timeout: 60_000 }, async () => {
  const id = await createSession();
  const spawn = (title, ...steps) => ({ agent: "W", title, prompt: JSON.stringify(steps) });
  await send(
    id,
    { usage: { tokens: input(100), costUsd: 0.01 } },
    {
      tool: "spawn_subagents",
      input: {
        subagents: [
          spawn("Works", { usage: { tokens: input(2000), costUsd: 0.5 } }, { reply: "Done." }),
          spawn("Fails once", { usage: { tokens: input(300), costUsd: 0.03 } }, { errorUnlessRetry: "Broke." }, { reply: "Fixed." }),
        ],
      },
    },
    { reply: "Started." }
  );
  const failed = await waitFor(
    id,
    (session) => !session.activeRun && session.subagents.some((s) => s.status === "failed") && session.runs.length > 1
  );
  const broken = failed.subagents.find((s) => s.status === "failed");
  assert.deepEqual(used(broken.runs), [{ tokens: input(300), costUsd: 0.03 }]);

  const note = JSON.stringify([{ usage: { tokens: input(40), costUsd: 0.04 } }, { reply: "Fixed." }]);
  await send(id, { tool: "retry_subagent", input: { id: broken.id, note } }, { reply: "Again." });
  const session = await waitFor(
    id,
    ({ activeRun, subagents }) => !activeRun && subagents.every((s) => s.status === "completed")
  );
  const runsOf = (title) => session.subagents.find((s) => s.title === title).runs;
  assert.deepEqual(used(runsOf("Works")), [{ tokens: input(2000), costUsd: 0.5 }]);
  assert.deepEqual(used(runsOf("Fails once")), [
    { tokens: input(300), costUsd: 0.03 },
    { tokens: input(40), costUsd: 0.04 },
  ]);
  assert.deepEqual(runsOf("Fails once").map((run) => run.status), ["failed", "completed"]);
  assert.ok(session.runs.every((run) => run.trigger !== "subagent"), "they aren't the session's own runs");

  // The subagent's own page shows the same runs.
  const child = await detail(broken.sessionId);
  assert.deepEqual(child.runs, runsOf("Fails once"));
});

test("the page's copy follows the events to the same runs", { timeout: 60_000 }, async () => {
  const id = await createSession();
  await send(id, { usage: { tokens: input(1000), costUsd: 0.25 } }, { reply: "One." });
  await waitFor(id, idle(1));
  await send(
    id,
    { usage: { tokens: input(70), costUsd: 0.07 } },
    {
      tool: "spawn_subagents",
      input: { subagents: [{ agent: "W", title: "S", prompt: JSON.stringify([{ usage: { tokens: input(9) } }, { reply: "!" }]) }] },
    },
    { reply: "Two." }
  );
  // The report of the subagent wakes the manager: a third run.
  const session = await waitFor(id, idle(3));

  const events = await sql`select event, seq, at, run_id from session_events where session_id = ${id} order by seq`;
  const start = { title: "", updatedAt: "", messages: [], agent: null, activeRun: null, agentId: null, runs: [], subagents: [] };
  const followed = events.reduce(
    (state, { event, seq, at, run_id }) =>
      applySessionEvent(state, {
        ...(typeof event === "string" ? JSON.parse(event) : event),
        seq,
        at: new Date(at).toISOString(),
        ...(run_id && { runId: run_id }),
      }),
    start
  );
  // Their times are the events', a few milliseconds from the table's.
  const comparable = ({ createdAt, startedAt, finishedAt, ...run }) => ({
    ...JSON.parse(JSON.stringify(run)),
    times: [createdAt, startedAt, finishedAt].map(Boolean),
  });
  assert.deepEqual(followed.runs.map(comparable), session.runs.map(comparable));
  assert.deepEqual(followed.subagents.map((s) => s.runs), session.subagents.map((s) => s.runs));
});
