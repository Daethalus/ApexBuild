// An agent's models have priorities: the next one is used when those before it
// fail, and models with the same priority take turns (src/server/model-turns.ts).
// Over HTTP, with this test as the worker and the runners.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const { takeTurns } = await import("../src/server/model-turns.ts");
const { baseUrl } = await startTestServer();
const { call, signUp, makeWorkspace, queueRun, send, addWorker } = worldOf(baseUrl);

const admin = await signUp({ admin: true });
const worker = await addWorker(admin);
await worker.beat({ status: ready() });

const OPUS = { runtime: "claude-agent-sdk", model: "claude-opus-5-6" };
const SONNET = { runtime: "claude-agent-sdk", model: "claude-sonnet-5-6" };
const GPT = { runtime: "codex-sdk", model: "gpt-6.3-astra" };
const LUNA = { runtime: "codex-sdk", model: "gpt-6-luna" };
const names = {
  [OPUS.model]: ["Claude Agent SDK", "Claude Opus 5.6"],
  [SONNET.model]: ["Claude Agent SDK", "Claude Sonnet 5.6"],
  [GPT.model]: ["Codex SDK", "GPT-6.3-Astra"],
};

/** A workspace whose default manager runs on `runtimes`. */
async function workspaceOn(runtimes) {
  const workspace = await makeWorkspace(admin);
  const agent = await create(workspace, { name: "Lead", role: "manager", isDefault: true, runtimes });
  return { ...workspace, agent };
}

async function create(workspace, body, status = 201) {
  const { data } = await call(`${workspace.base}/agents`, { method: "POST", headers: admin.headers, body, status });
  return data.agent ?? data.error;
}

const update = async (workspace, body, status = 200) =>
  (await call(`${workspace.base}/agents/${workspace.agent.id}`, { method: "PATCH", headers: admin.headers, body, status })).data;

/** The models a run tries, in order. */
const modelsOf = async ({ runId }) => {
  const [run] = await sql`select assignment from runs where id = ${runId}`;
  return run.assignment.agent.runtimes.map((runtime) => runtime.model.id);
};

const claimed = new Map();
/** The run as the worker got it: a claim takes every queued one. */
async function claim({ runId }) {
  if (!claimed.has(runId)) for (const run of await worker.claim(20)) claimed.set(run.runId, run);
  assert.ok(claimed.has(runId), "the run was claimed");
  return claimed.get(runId);
}

/** Ends the run as its runner would after `model` replied. */
async function finish({ runId }, model) {
  const run = await claim({ runId });
  const [runtime, name] = names[model];
  const response = await fetch(`${baseUrl}/api/runner/runs/${runId}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${run.token}` },
    body: JSON.stringify({
      events: [
        { seq: 1, type: "run-started" },
        {
          seq: 2,
          type: "agent-updated",
          agent: { manager: { name: "Lead", runtime, model: name, status: "completed", step: "Done", stats: {} } },
        },
        { seq: 3, type: "run-finished", status: "completed" },
      ],
    }),
  });
  assert.equal(response.status, 200, await response.text());
}

test("turns: by priority, then whose last turn is the longest ago", () => {
  const runtime = (id, priority) => ({ id: "r", name: "R", model: { id, name: id }, priority });
  const ids = ({ runtimes }) => runtimes.map(({ model }) => model.id).join("");
  const models = [runtime("a", 1), runtime("b", 1), runtime("c", 1), runtime("d", 2), runtime("e", 2), runtime("f", 3)];

  const seen = [];
  let turns = [];
  for (let i = 0; i < 4; i++) {
    const taken = takeTurns(models, turns, () => false);
    seen.push(ids(taken));
    turns = taken.turns;
  }
  // Every priority has turns of its own, and a model alone at its own has none to take.
  assert.deepEqual(seen, ["abcdef", "bcaedf", "cabdef", "abcedf"]);
  assert.ok(!turns.includes("r/f"));

  // The session's model goes first and takes no turn.
  const stays = takeTurns(models.slice(0, 3), ["r/b"], ({ model }) => model.id === "b");
  assert.deepEqual([ids(stays), stays.turns], ["bac", ["r/b"]]);

  // A new model is next, and one that is gone is forgotten.
  const changed = takeTurns([runtime("a", 1), runtime("new", 1)], ["r/a", "r/gone"], () => false);
  assert.deepEqual([ids(changed), changed.turns], ["newa", ["r/a", "r/new"]]);
});

test("new sessions take turns between models with the same priority, and a session keeps its model", async () => {
  const workspace = await workspaceOn([
    { ...SONNET, priority: 2 },
    { ...OPUS, priority: 1 },
    { ...GPT, priority: 1 },
  ]);
  const first = await queueRun(workspace);
  const second = await queueRun(workspace);
  const third = await queueRun(workspace);
  assert.deepEqual(await modelsOf(first), [OPUS.model, GPT.model, SONNET.model]);
  assert.deepEqual(await modelsOf(second), [GPT.model, OPUS.model, SONNET.model]);
  assert.deepEqual(await modelsOf(third), [OPUS.model, GPT.model, SONNET.model]);

  // The next message of a session goes to the model that replied, whoever's turn it is.
  await finish(first, OPUS.model);
  assert.deepEqual(await modelsOf(await send(workspace, first.sessionId)), [OPUS.model, GPT.model, SONNET.model]);
  // Also when that wasn't the one it tried first.
  await finish(third, GPT.model);
  assert.deepEqual(await modelsOf(await send(workspace, third.sessionId)), [GPT.model, OPUS.model, SONNET.model]);
  // Neither took a turn: it is still GPT's.
  assert.deepEqual(await modelsOf(await queueRun(workspace)), [GPT.model, OPUS.model, SONNET.model]);

  // A model of a later priority is no reason to stay: the first is tried again.
  await finish(second, SONNET.model);
  assert.deepEqual((await modelsOf(await send(workspace, second.sessionId))).at(-1), SONNET.model);
});

test("models with different priorities are always tried in that order", async () => {
  const workspace = await workspaceOn([OPUS, GPT]);
  for (let i = 0; i < 3; i++) assert.deepEqual(await modelsOf(await queueRun(workspace)), [OPUS.model, GPT.model]);
  const [{ model_turns: turns }] = await sql`select model_turns from agents where id = ${workspace.agent.id}`;
  assert.deepEqual(turns, []);
});

test("the API gives every model a priority, in order, and refuses a bad one", async () => {
  const workspace = await workspaceOn([OPUS, GPT]);
  assert.deepEqual(workspace.agent.runtimes, [{ ...OPUS, priority: 1 }, { ...GPT, priority: 2 }]);

  const { agent } = await update(workspace, { runtimes: [{ ...OPUS, priority: 3 }, { ...GPT, priority: 1 }, LUNA] });
  assert.deepEqual(agent.runtimes, [{ ...GPT, priority: 1 }, { ...OPUS, priority: 3 }, { ...LUNA, priority: 3 }]);

  for (const priority of [0, 6, 1.5, "1"]) {
    const { error } = await update(workspace, { runtimes: [OPUS, { ...GPT, priority }] }, 400);
    assert.equal(error, "`priority` must be a whole number from 1, which goes first, to 5 (entry 2).");
  }
  const { error } = await update(workspace, { runtimes: [OPUS, { ...OPUS, priority: 1 }] }, 400);
  assert.equal(error, "Claude Opus 5.6 on Claude Agent SDK is in the list twice (entry 2).");
});

test("an agent saved before there were priorities keeps its order", async () => {
  const workspace = await workspaceOn([OPUS]);
  await sql`update agents set runtimes = ${sql.json([GPT, OPUS, { runtime: "gone", model: "x" }])} where id = ${workspace.agent.id}`;
  const { data } = await call(`${workspace.base}/agents/${workspace.agent.id}`, { headers: admin.headers, status: 200 });
  assert.deepEqual(data.agent.runtimes.map(({ priority }) => priority), [1, 2, 3]);
  assert.deepEqual(data.agent.issues, [
    { level: "warning", message: 'Runtime "gone" (priority 3) is no longer available, so it is skipped.' },
  ]);
  for (let i = 0; i < 2; i++) assert.deepEqual(await modelsOf(await queueRun(workspace)), [GPT.model, OPUS.model]);
});

test("subagents started together get different models", async () => {
  const workspace = await makeWorkspace(admin);
  await create(workspace, {
    name: "Helper",
    role: "worker",
    runtimes: [{ ...OPUS, priority: 1 }, { ...GPT, priority: 1 }],
  });
  const { runId } = await queueRun(workspace);
  const run = await claim({ runId });
  const response = await fetch(`${baseUrl}/api/runner/runs/${runId}/tools/spawn_subagents`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${run.token}` },
    body: JSON.stringify({
      callId: randomUUID(),
      input: { subagents: [1, 2, 3].map((part) => ({ agent: "Helper", title: `Part ${part}`, prompt: "Do it." })) },
    }),
  });
  const { content, isError } = await response.json();
  assert.equal(isError, false, content);
  const rows = await sql`select run_id, title from subagents where spawned_by_run_id = ${runId} order by title`;
  const firsts = await Promise.all(rows.map(async (row) => (await modelsOf({ runId: row.run_id }))[0]));
  assert.deepEqual(firsts, [OPUS.model, GPT.model, OPUS.model]);
});

test("a director's models take turns too", async () => {
  const user = await signUp();
  await call("/director", {
    method: "PATCH",
    headers: user.headers,
    body: { runtimes: [{ ...OPUS, priority: 1 }, { ...GPT, priority: 1 }] },
    status: 200,
  });
  const firsts = [];
  for (let i = 0; i < 3; i++) {
    const { data } = await call("/sessions", { method: "POST", headers: user.headers, body: { kind: "director" }, status: 201 });
    await call(`/sessions/${data.session.id}/runs`, {
      method: "POST",
      headers: user.headers,
      body: { message: "Hello." },
      status: 202,
    });
    const [run] = await sql`select id from runs where session_id = ${data.session.id}`;
    firsts.push((await modelsOf({ runId: run.id }))[0]);
  }
  assert.deepEqual(firsts, [OPUS.model, GPT.model, OPUS.model]);
});
