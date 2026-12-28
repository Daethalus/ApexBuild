// The files workers keep for sessions between their runs (docs/runtimes.md §5):
// the table of what happens to them, and the same over HTTP with what the
// database knows.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { finishRun, ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { decideSessionFiles } from "../src/server/session-files.ts";
import { parseWorkspaceState } from "../src/server/runner-protocol.ts";
import { copyKey, parseSessionData } from "../src/server/worker-report.ts";

process.env.APEX_CLAIM_WAIT_MS = "300";
const { baseUrl } = await startTestServer({ runtime: "container" });

const HOUR = 3_600_000;
const GB = 1024 ** 3;
const now = 1_000 * 24 * HOUR;
const DEFAULTS = { compactAfterHours: 24, keepDays: 30, subagentKeepDays: 3, maxGb: null };
const facts = (idleHours, more = {}) => ({
  subagent: false, archived: false, active: false, clean: false, merged: true, idleSince: now - idleHours * HOUR, ...more,
});
/** The action for each `[item, facts]`, by position; null for none. */
function decide(list, settings = {}, freeBytes) {
  const items = list.map(([item], i) => ({ sessionId: `s${i}`, state: "ready", ...item }));
  const known = new Map(list.flatMap(([, about], i) => (about ? [[copyKey(items[i]), about]] : [])));
  const report = { items, ...(freeBytes !== undefined && { freeBytes }) };
  const actions = new Map(
    decideSessionFiles(report, known, { ...DEFAULTS, ...settings }, now).map((a) => [a.sessionId, a.action])
  );
  return items.map((item) => actions.get(item.sessionId) ?? null);
}
const one = (item, about, settings) => decide([[item, about]], settings)[0];

test("a session that doesn't exist: deleted, unless it is busy", () => {
  assert.equal(one({}, null), "delete");
  assert.equal(one({ state: "compacted" }, null), "delete");
  assert.equal(one({ busy: true }, null), null);
});

test("a session that is done: deleted after an hour for a subagent, a day for others", () => {
  const off = { compactAfterHours: null };
  assert.equal(one({}, facts(0.9, { clean: true, subagent: true }), off), null);
  assert.equal(one({}, facts(1, { clean: true, subagent: true }), off), "delete");
  assert.equal(one({}, facts(23, { clean: true }), off), null);
  assert.equal(one({}, facts(24, { clean: true }), off), "delete");
  assert.equal(one({ state: "compacted" }, facts(24, { clean: true }), off), "delete");
  assert.equal(one({}, facts(24, { clean: true, merged: false }), off), null, "not merged yet");
  assert.equal(one({}, facts(24, { clean: false }), off), null, "something was left there");
});

test("archived, or idle for a while: compacted, once", () => {
  assert.equal(one({}, facts(23)), null);
  assert.equal(one({}, facts(24)), "compact");
  assert.equal(one({ state: "compacted" }, facts(24)), null);
  assert.equal(one({}, facts(2), { compactAfterHours: 2 }), "compact");
  assert.equal(one({}, facts(700), { compactAfterHours: null }), null);
  assert.equal(one({}, facts(0, { archived: true })), "compact");
  assert.equal(one({ state: "compacted" }, facts(0, { archived: true })), null);
});

test("idle for the days it is kept: deleted, sooner for subagents", () => {
  assert.equal(one({ state: "compacted" }, facts(30 * 24 - 1)), null);
  assert.equal(one({ state: "compacted" }, facts(30 * 24)), "delete");
  assert.equal(one({ state: "compacted" }, facts(3 * 24, { subagent: true })), "delete");
  assert.equal(one({ state: "compacted" }, facts(999 * 24), { keepDays: null }), null);
  assert.equal(one({ state: "compacted" }, facts(999 * 24, { subagent: true }), { subagentKeepDays: null }), null);
});

test("never one that has a run or a message waiting, or that the worker is busy with", () => {
  const old = facts(9_999, { clean: true, archived: true });
  for (const state of ["ready", "compacted"]) {
    assert.equal(one({ state, bytes: 99 * GB }, { ...old, active: true }, { maxGb: 1 }), null);
    assert.equal(one({ state, bytes: 99 * GB, busy: true }, old, { maxGb: 1 }), null);
  }
});

test("over the limit: the longest idle first, packed and then deleted, until enough is freed", () => {
  const four = (...states) => states.map((state, i) => [{ state, bytes: 4 * GB }, facts([1, 9, 5, 3][i])]);
  const all = four("ready", "ready", "ready", "ready");
  assert.deepEqual(decide(all, { maxGb: 16 }), [null, null, null, null], "not over it");
  assert.deepEqual(decide(all, { maxGb: 14 }), [null, "compact", null, null]);
  assert.deepEqual(decide(all, { maxGb: 13 }), [null, "compact", "compact", null]);
  // All packed and still over: the rest waits for the real sizes in the next report.
  assert.deepEqual(decide(all, { maxGb: 1 }), ["compact", "compact", "compact", "compact"]);
  const packed = four("compacted", "compacted", "compacted", "ready");
  assert.deepEqual(decide(packed, { maxGb: 14 }), [null, null, null, "compact"]);
  assert.deepEqual(decide(packed, { maxGb: 11 }), [null, "delete", null, "compact"]);

  // What was never pushed goes last, also when it is idle longer.
  const half = packed.map(([item], i) => [{ ...item, state: "compacted" }, facts([1, 9, 5, 3][i], { clean: i === 3, merged: false })]);
  assert.deepEqual(decide(half, { maxGb: 14 }), [null, null, null, "delete"]);
  assert.deepEqual(decide(half, { maxGb: 11 }), [null, "delete", null, "delete"]);

  // What the other rules free already counts.
  const gone = [[{ bytes: 4 * GB }, null], ...all];
  assert.deepEqual(decide(gone, { maxGb: 16 }), ["delete", null, null, null, null]);
  const archived = [[{ bytes: 4 * GB }, facts(1, { archived: true })], ...all];
  assert.deepEqual(decide(archived, { maxGb: 18 }), ["compact", null, null, null, null]);
  // What is in use counts too, but others make the room.
  const busy = [[{ bytes: 8 * GB, busy: true }, facts(99)], ...all];
  assert.deepEqual(decide(busy, { maxGb: 22 }), [null, null, "compact", null, null]);
  // Not measured yet: left for a later report.
  assert.deepEqual(decide([[{}, facts(20)], ...all], { maxGb: 14 }), [null, null, "compact", null, null]);
  // No space for an archive: packing would fail each time.
  assert.deepEqual(decide(all, { maxGb: 13 }, GB), [null, "delete", null, null]);
});

test("two copies of one session are decided each by itself, and the action names the copy", () => {
  const items = [
    { sessionId: "s", engine: "docker", isolation: "container", state: "ready" },
    { sessionId: "s", engine: "podman", isolation: "container", state: "ready" },
    { sessionId: "s", engine: "podman", isolation: "vm", state: "ready" },
  ];
  const known = new Map(items.map((item, i) => [copyKey(item), facts(25, { clean: i === 1 })]));
  assert.deepEqual(decideSessionFiles({ items }, known, { ...DEFAULTS, compactAfterHours: 48 }, now), [
    { sessionId: "s", engine: "podman", isolation: "container", action: "delete" },
  ]);
});

test("a report is read as far as it can be", () => {
  const id = randomUUID();
  const other = randomUUID();
  assert.equal(parseSessionData({}), undefined);
  assert.deepEqual(
    parseSessionData({
      freeBytes: -1,
      items: [
        5,
        { sessionId: "../x", state: "ready" },
        { sessionId: other, state: "gone" },
        { sessionId: id, state: "ready", bytes: "5", busy: 1 },
        { sessionId: id, state: "compacted" },
        { sessionId: other, state: "compacted", bytes: 7, busy: false },
        { sessionId: other, state: "ready", engine: "podman", isolation: "vm" },
        { sessionId: other, state: "ready", engine: "Podman!" },
        { sessionId: other, state: "ready", isolation: "x" },
      ],
    }),
    {
      items: [
        { sessionId: id, state: "ready", busy: true },
        { sessionId: other, state: "compacted", bytes: 7 },
        { sessionId: other, engine: "podman", isolation: "vm", state: "ready" },
      ],
    }
  );
  const many = Array.from({ length: 5_001 }, () => ({ sessionId: randomUUID(), state: "ready" }));
  assert.equal(parseSessionData({ items: many }).items.length, 5_000);
});

test("a run's report of its directory is taken whole or not at all", () => {
  const dirt = { path: "app", kind: "unpushed", detail: "2 commits" };
  assert.deepEqual(parseWorkspaceState({ clean: true }), { clean: true });
  assert.deepEqual(parseWorkspaceState({ clean: false, dirty: [dirt] }), { clean: false, dirty: [dirt] });
  for (const bad of [
    undefined, null, [], {}, { clean: "true" }, { clean: true, dirty: [dirt] }, { clean: false, dirty: {} },
    { clean: false, dirty: [{ ...dirt, kind: "x" }] }, { clean: false, dirty: [{ ...dirt, path: "x".repeat(4_097) }] },
    { clean: false, dirty: [{ ...dirt, detail: "x".repeat(201) }] }, { clean: false, dirty: Array(21).fill(dirt) },
  ]) {
    assert.equal(parseWorkspaceState(bad), undefined, JSON.stringify(bad)?.slice(0, 80));
  }
});

test("over HTTP: the answer follows the database and the worker's settings", async () => {
  const { call, signUp, makeWorkspace, queueRun, send, addWorker, settings } = worldOf(baseUrl);
  const admin = await signUp({ admin: true });
  const workspace = await makeWorkspace(admin);
  const worker = await addWorker(admin);
  await worker.beat({ status: ready() });

  /** A session whose run ended `hours` ago with `event`. */
  const session = async (hours, event) => {
    const run = await queueRun(workspace);
    const [claimed] = await worker.claim();
    assert.equal(claimed.runId, run.runId);
    await finishRun(baseUrl, claimed, event);
    await sql`update runs set finished_at = ${Date.now() - hours * HOUR}, created_at = ${Date.now() - hours * HOUR - 1000} where id = ${run.runId}`;
    return run.sessionId;
  };
  const clean = { workspace: { clean: true } };
  const done = await session(25, clean);
  const unmerged = await session(25, clean);
  const malformed = await session(25, { workspace: { clean: true, dirty: "x" } });
  const recent = await session(1, clean);
  const archived = await session(1);
  const waiting = await session(25, clean);
  const continued = await session(9_999, clean);
  const unknown = randomUUID();

  const [stored] = await sql`select * from runs where session_id = ${done}`;
  assert.deepEqual(stored.workspace_state, { clean: true });
  const [dropped] = await sql`select * from runs where session_id = ${malformed}`;
  assert.equal(dropped.status, "completed", "the event itself counts");
  assert.equal(dropped.workspace_state, null);

  const repositoryId = randomUUID();
  await sql`insert into repositories (id, workspace_id, name, url, default_branch) values (${repositoryId}, ${workspace.id}, 'app', 'https://x.example/app', 'main')`;
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha) values (${unmerged}, ${repositoryId}, 'b', 'main', 'abcdef0')`;
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha, auto_merge_state) values (${done}, ${repositoryId}, 'b', 'main', 'abcdef0', 'merged')`;
  await sql`update sessions set archived_at = ${Date.now()} where id = ${archived}`;
  await sql`insert into queued_messages (session_id, message_id, text) values (${waiting}, 'm', 'x')`;
  await send(workspace, continued);

  const ids = [done, unmerged, malformed, recent, archived, waiting, continued, unknown];
  const report = { items: ids.map((sessionId) => ({ sessionId, state: "ready", bytes: 10 })), freeBytes: 5 };
  const answer = async () =>
    Object.fromEntries((await worker.beat({ sessionData: report })).sessionData.map((a) => [ids.indexOf(a.sessionId), a.action]));
  assert.deepEqual(await answer(), { 0: "delete", 1: "compact", 2: "compact", 4: "compact", 7: "delete" });

  await settings(admin, worker.name, { sessionData: { compactAfterHours: null, keepDays: 1 } });
  assert.deepEqual(await answer(), { 0: "delete", 1: "delete", 2: "delete", 4: "compact", 7: "delete" });

  const { data } = await call("/workers", { headers: admin.headers });
  assert.deepEqual(data.workers.find((w) => w.id === worker.name).sessionData, { sessions: 8, bytes: 80 });
});

test("a session that ran in several places: each copy is judged by the runs that worked in it", async () => {
  const { call, signUp, makeWorkspace, queueRun, send, addWorker } = worldOf(baseUrl);
  const admin = await signUp({ admin: true });
  const workspace = await makeWorkspace(admin);
  // Or the sweeper makes a run of the message the test before left.
  await sql`delete from queued_messages`;
  await sql`update runs set status = 'cancelled' where status = 'queued'`;
  const [a, b] = [await addWorker(admin), await addWorker(admin)];
  for (const worker of [a, b]) await worker.beat({ status: ready() });
  const { sessionId } = await queueRun(workspace);
  let runs = 0;
  /** The session's next run on `worker`; gives its assignment. */
  const run = async (worker, clean, isolation = "container", engine = "docker") => {
    if (runs++) await send(workspace, sessionId);
    const [claimed] = (await worker.post("/claim", { slots: 1, provider: "test", isolation, engine })).data.runs;
    assert.equal(claimed.session.id, sessionId);
    const response = await fetch(`${baseUrl}/api/runner/runs/${claimed.runId}`, { headers: { Authorization: `Bearer ${claimed.token}` } });
    assert.equal(response.status, 200);
    await finishRun(baseUrl, claimed, { workspace: { clean } });
    await sql`update runs set finished_at = ${Date.now() - 25 * HOUR}, created_at = ${Date.now() - 26 * HOUR + runs} where id = ${claimed.runId}`;
    return (await response.json()).assignment;
  };
  const copy = (isolation, engine) => ({ sessionId, state: "ready", bytes: 1, isolation, engine });
  const actions = async (worker, isolation = "container", engine = "docker") =>
    (await worker.beat({ sessionData: { items: [copy(isolation, engine)] } })).sessionData.map((x) => x.action);

  assert.equal((await run(a, false)).filesOutdated, undefined);
  assert.equal((await run(b, true)).filesOutdated, undefined, "it has no old files there");
  assert.deepEqual(await actions(a), ["compact"], "work that exists only here isn't done");
  assert.deepEqual(await actions(b), ["delete"]);
  assert.deepEqual(await actions(b, "vm"), ["compact"], "nothing is known of those files");

  assert.equal((await run(a, true)).filesOutdated, true);
  assert.equal((await run(a, true)).filesOutdated, undefined, "now it is where the session left off");
  assert.deepEqual(await actions(a), ["delete"]);
  // Beside each other on one worker.
  assert.equal((await run(a, true, "vm")).filesOutdated, undefined);
  assert.equal((await run(a, false)).filesOutdated, true);
  assert.deepEqual(await actions(a, "vm"), ["delete"]);
  assert.deepEqual(await actions(a), ["compact"]);

  // Switched to Podman, where the session went on and pushed everything. What it left in Docker isn't done.
  assert.equal((await run(a, true, "container", "podman")).filesOutdated, undefined);
  const both = { items: [copy("container", "docker"), copy("container", "podman"), copy("vm", "podman")] };
  assert.deepEqual((await a.beat({ sessionData: both })).sessionData, [
    { sessionId, engine: "docker", isolation: "container", action: "compact" },
    { sessionId, engine: "podman", isolation: "container", action: "delete" },
    { sessionId, engine: "podman", isolation: "vm", action: "compact" },
  ]);
  const { data } = await call("/workers", { headers: admin.headers });
  assert.deepEqual(data.workers.find((w) => w.id === a.name).sessionData, { sessions: 1, bytes: 3 });
  // And back.
  assert.equal((await run(a, false)).filesOutdated, true);
});

test("a worker that was removed and added again isn't taken for the old one", async () => {
  const { call, signUp, makeWorkspace, queueRun, addWorker } = worldOf(baseUrl);
  const admin = await signUp({ admin: true });
  const workspace = await makeWorkspace(admin);
  const worker = await addWorker(admin);
  await worker.beat({ status: ready() });
  const { runId, sessionId } = await queueRun(workspace);
  const [claimed] = (await worker.post("/claim", { slots: 1, provider: "test", isolation: "container", engine: "docker" })).data.runs;
  assert.equal(claimed.runId, runId);
  await finishRun(baseUrl, claimed, { workspace: { clean: true } });
  await sql`update runs set finished_at = ${Date.now() - 25 * HOUR} where id = ${runId}`;
  const report = { sessionData: { items: [{ sessionId, engine: "docker", isolation: "container", state: "ready" }] } };
  assert.equal((await worker.beat(report)).sessionData[0].action, "delete");
  await call(`/workers/${worker.name}`, { method: "DELETE", headers: admin.headers, status: 200 });
  const { data } = await call("/workers", { method: "POST", body: { name: worker.name }, headers: admin.headers, status: 201 });
  const again = await call("/worker/heartbeat", {
    method: "POST",
    body: { instanceId: randomUUID(), slots: 1, provider: "test", isolation: "container", sandboxes: [], ...report },
    headers: { Authorization: `Bearer ${data.token}` },
    status: 200,
  });
  assert.equal(again.data.sessionData[0].action, "compact");
});

test("a session that waits for its subagents keeps its files, unless it is archived", async () => {
  const { signUp, makeWorkspace, queueRun, addWorker } = worldOf(baseUrl);
  const admin = await signUp({ admin: true });
  const workspace = await makeWorkspace(admin);
  const worker = await addWorker(admin);
  await worker.beat({ status: ready() });
  const [parent, child] = [await queueRun(workspace), await queueRun(workspace)];
  for (const run of await worker.claim()) await finishRun(baseUrl, run);
  await sql`update runs set finished_at = ${Date.now() - 999 * HOUR} where session_id = ${parent.sessionId}`;
  await sql`insert into subagents (id, workspace_id, parent_session_id, session_id, batch_id, agent_id, agent_name, title, prompt, run_id, status)
    values (${randomUUID()}, ${workspace.id}, ${parent.sessionId}, ${child.sessionId}, ${randomUUID()}, ${randomUUID()}, 'A', 'T', 'P', ${child.runId}, 'running')`;
  const actions = async () => (await worker.beat({ sessionData: { items: [{ sessionId: parent.sessionId, state: "ready" }] } })).sessionData;
  assert.deepEqual(await actions(), []);
  await sql`update sessions set archived_at = ${Date.now()} where id = ${parent.sessionId}`;
  assert.equal((await actions())[0].action, "delete");
});

test("a report of 5000 sessions is answered from indexes", async () => {
  const { db } = await import("../src/server/db/index.ts");
  const { sql: raw } = await import("drizzle-orm");
  const { loadSessionFacts, sessionFactsQuery } = await import("../src/server/session-files-store.ts");
  const copy = () => ({ sessionId: randomUUID(), engine: "docker", isolation: "container" });
  const steps = (await db().all(raw`explain query plan ${sessionFactsQuery("w", [copy()])}`)).map((row) => row.detail);
  const scans = steps.filter((step) => /^SCAN (?!CONSTANT|reported)/.test(step));
  assert.deepEqual(scans, [], steps.join("\n"));
  // Both questions about the last runs, without their rows and the long assignments in them.
  assert.equal(steps.filter((step) => /SEARCH r USING COVERING INDEX runs_session_idx/.test(step)).length, 2, steps.join("\n"));
  const started = performance.now();
  assert.equal((await loadSessionFacts("w", Array.from({ length: 5_000 }, copy))).size, 0);
  assert.ok(performance.now() - started < 1_000);
});
