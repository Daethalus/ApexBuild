import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { workerTokenFor } from "./helpers/workers.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { ENDPOINT_READER } from "@apex/protocol/model-endpoints";


// Model check integration tests: queueing rules, dispatch through the worker
// API, the runner's job and report, and failures. Run against the test server
// *without* a worker, with the dispatch timeouts shortened:
//   node --test tests/discoveries.test.mjs
//
// It clears `runtime_models` in the test database, so the catalog starts out
// never reported. Checks and worker liveness are global: run it on its own,
// not in parallel with other files that register workers or claim
// (`node --test --test-concurrency=1` for several files).
const { baseUrl } = await startTestServer();

const QUEUE_TIMEOUT_MS = Number(process.env.APEX_QUEUE_TIMEOUT_MS ?? 120_000);

test("model checks", { timeout: 180_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;

  async function api(path, { workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = response.status === 204 ? "" : await response.text();
    const data = text ? JSON.parse(text) : undefined;
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return data;
  }

  async function workerRequest(path, { workerId, ...body }) {
    const response = await fetch(new URL(`/api/worker${path}`, baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await workerTokenFor(workerId)}` },
      body: JSON.stringify(body),
    });
    const data = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    return { status: response.status, data };
  }

  /** A runner request with a run token. */
  async function runner(id, path = "", { token, method = "GET", body } = {}) {
    const response = await fetch(new URL(`/api/runner/runs/${encodeURIComponent(id)}${path}`, baseUrl), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : undefined };
  }

  const identity = () => ({ workerId: `w-${randomUUID()}`, instanceId: randomUUID() });

  const heartbeat = (id, sandboxes = []) =>
    workerRequest("/heartbeat", { ...id, provider: "test", isolation: "container", slots: 4, sandboxes });

  /** Claim, keeping only model checks (the test database may hold stray runs). */
  async function claimChecks(id, slots = 4) {
    const res = await workerRequest("/claim", { ...id, slots, provider: "test", isolation: "container" });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data.runs.filter((run) => run.runId.startsWith("discovery-"));
  }

  async function claimCheck(id, checkId) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const found = (await claimChecks(id)).find((run) => run.runId === checkId);
      if (found) return found;
    }
    throw new Error(`Timed out claiming ${checkId}`);
  }

  const checkRow = async (id) => (await sql`select * from model_discoveries where id = ${id}`)[0];

  /** No worker is online, whatever earlier tests left behind. */
  const allWorkersOffline = () => sql`update workers set last_seen_at = now() - 3600000`;

  /**
   * A new user and their workspace. Model checks are each user's own (they
   * run with the user's model secrets), so every
   * test starts from an account with no check yet.
   */
  async function workspace() {
    const fresh = await signUp();
    authCookie = fresh.cookie;
    userIds.push(fresh.userId);
    // The Workers list is Server settings: only a server admin reads it.
    await sql`update users set server_admin = true where id = ${fresh.userId}`;
    const data = await api("/workspaces", {
      method: "POST",
      body: { name: `Model check test ${randomUUID()}` },
      status: 201,
    });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  async function waitFor(label, fn, timeout = 20_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async function signUp() {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name: "Model check test",
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
    return { cookie: setCookie.split(";")[0], userId: JSON.parse(text).user.id };
  }

  const userIds = [];
  const signedUp = await signUp();
  authCookie = signedUp.cookie;
  userIds.push(signedUp.userId);
  // The Workers list is Server settings: only a server admin reads it.
  await sql`update users set server_admin = true where id = ${signedUp.userId}`;
  await sql`delete from runtime_models`;
  await sql`delete from model_discoveries`;

  try {
    await t.test("an automatic check waits for a worker, then runs once and fills the catalog", async () => {
      const ws = await workspace();
      await allWorkersOffline();

      // The catalog was never reported, but no worker could run a check.
      const none = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.equal(none.discovery, null);

      const worker = identity();
      assert.equal((await heartbeat(worker)).status, 200);
      const { discovery: queued } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.equal(queued.status, "queued");
      assert.equal(queued.trigger, "auto");
      assert.ok(queued.id.startsWith("discovery-"));

      // A waiting check covers further requests, forced or not.
      const again = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.equal(again.discovery.id, queued.id);
      const forced = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });
      assert.equal(forced.discovery.id, queued.id);

      const claimed = await claimCheck(worker, queued.id);
      assert.equal(claimed.attempt, 1);
      assert.ok(claimed.timeoutMs > 0);

      // The runner's job is the check, with the workspace's (empty) secrets.
      assert.equal((await runner(queued.id, "", { token: "wrong" })).status, 404);
      const job = await runner(queued.id, "", { token: claimed.token });
      assert.equal(job.status, 200, JSON.stringify(job.data));
      assert.deepEqual(job.data, { discovery: { discoveryId: queued.id, modelSecrets: {} } });
      assert.equal((await api("/runtimes/discovery", { workspace: ws.slug })).discovery.status, "running");
      // A check is not a run.
      const events = await runner(queued.id, "/events", {
        token: claimed.token,
        method: "POST",
        body: { events: [{ seq: 1, type: "heartbeat" }] },
      });
      assert.equal(events.status, 404);

      // Report every runtime of the catalog.
      const { runtimes } = await api("/runtimes");
      const report = {
        runtimes: runtimes.map((runtime) => ({
          id: runtime.id,
          models: [{ id: `checked-${runtime.id}`, name: `Checked ${runtime.name}` }],
        })),
      };
      const reported = await runner(queued.id, "/runtimes", { token: claimed.token, method: "POST", body: report });
      assert.equal(reported.status, 204, JSON.stringify(reported.data));

      const done = await api("/runtimes/discovery", { workspace: ws.slug });
      assert.equal(done.discovery.status, "completed");
      assert.ok(done.discovery.finishedAt);
      const { runtimes: listed } = await api("/runtimes");
      for (const runtime of listed) {
        assert.deepEqual(runtime.models.map((m) => m.id), [`checked-${runtime.id}`]);
      }

      // The check is over: no second report, and its sandbox goes.
      const late = await runner(queued.id, "/runtimes", { token: claimed.token, method: "POST", body: report });
      assert.equal(late.status, 410);
      const beat = await heartbeat(worker, [{ runId: queued.id, attempt: 1, state: "running" }]);
      assert.deepEqual(beat.data.destroy, [{ runId: queued.id, attempt: 1 }]);
      // The sandbox exiting afterwards changes nothing.
      await workerRequest(`/sandboxes/${queued.id}/exited`, { ...worker, attempt: 1, stage: "run" });
      assert.equal((await checkRow(queued.id)).status, "completed");

      // A fresh catalog needs no automatic check; asking for one still queues it.
      const auto = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.equal(auto.discovery.id, queued.id);
      const manual = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });
      assert.notEqual(manual.discovery.id, queued.id);
      assert.equal(manual.discovery.trigger, "manual");
      await claimCheck(worker, manual.discovery.id);
      await workerRequest(`/sandboxes/${manual.discovery.id}/exited`, { ...worker, attempt: 1, stage: "run" });
    });

    await t.test("a worker that starts after the last check gets an automatic one, once", async () => {
      const ws = await workspace();
      await allWorkersOffline();
      const worker = identity();
      await heartbeat(worker);
      const { discovery } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });
      const claimed = await claimCheck(worker, discovery.id);
      assert.equal((await runner(discovery.id, "", { token: claimed.token })).status, 200);
      const { runtimes } = await api("/runtimes");
      const reported = await runner(discovery.id, "/runtimes", {
        token: claimed.token,
        method: "POST",
        body: { runtimes: runtimes.map((runtime) => ({ id: runtime.id, models: runtime.models })) },
      });
      assert.equal(reported.status, 204);

      // A fresh catalog and a recent check: nothing to do.
      const fresh = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.equal(fresh.discovery.id, discovery.id);

      // A worker (re)starts: its sandboxes may offer other models.
      await heartbeat(identity());
      const { discovery: restarted } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.notEqual(restarted.id, discovery.id);
      assert.equal(restarted.trigger, "auto");

      // Even when that check fails, the same restart doesn't queue another.
      const second = await claimCheck(worker, restarted.id);
      await workerRequest(`/sandboxes/${restarted.id}/exited`, { ...worker, attempt: second.attempt, stage: "run" });
      const after = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.equal(after.discovery.id, restarted.id);
      assert.equal(after.discovery.status, "failed");
    });

    await t.test("a sandbox that can't be created is retried; a runner that exits early fails the check", async () => {
      const ws = await workspace();
      const worker = identity();
      await heartbeat(worker);
      const { discovery } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });

      const first = await claimCheck(worker, discovery.id);
      await workerRequest(`/sandboxes/${discovery.id}/exited`, {
        ...worker,
        attempt: 1,
        stage: "create",
        reason: "no capacity",
      });
      const requeued = await checkRow(discovery.id);
      assert.equal(requeued.status, "queued");
      assert.equal(requeued.worker_id, null);

      const second = await claimCheck(worker, discovery.id);
      assert.equal(second.attempt, 2);
      // The first attempt's token and sandbox are stale.
      assert.equal((await runner(discovery.id, "", { token: first.token })).status, 404);
      const beat = await heartbeat(worker, [
        { runId: discovery.id, attempt: 1, state: "running" },
        { runId: discovery.id, attempt: 2, state: "running" },
      ]);
      assert.deepEqual(beat.data.destroy, [{ runId: discovery.id, attempt: 1 }]);

      await workerRequest(`/sandboxes/${discovery.id}/exited`, {
        ...worker,
        attempt: 2,
        stage: "run",
        reason: "runner crashed",
      });
      const failed = (await api("/runtimes/discovery", { workspace: ws.slug })).discovery;
      assert.equal(failed.status, "failed");
      assert.equal(failed.error, "The runner stopped before reporting models: runner crashed");
    });

    await t.test("an empty report fails the check", async () => {
      const ws = await workspace();
      const worker = identity();
      await heartbeat(worker);
      const { discovery } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });
      const claimed = await claimCheck(worker, discovery.id);
      assert.equal((await runner(discovery.id, "", { token: claimed.token })).status, 200);
      const reported = await runner(discovery.id, "/runtimes", {
        token: claimed.token,
        method: "POST",
        body: { runtimes: [] },
      });
      assert.equal(reported.status, 204);
      const failed = (await api("/runtimes/discovery", { workspace: ws.slug })).discovery;
      assert.equal(failed.status, "failed");
      assert.match(failed.error, /No runtime reported its models/);
    });

    await t.test("a model secret change queues a check that gets the new secret", async () => {
      const ws = await workspace();
      await allWorkersOffline();
      const secret = `sk-ant-api03-${randomUUID()}`;

      // No worker online: the secret is saved, but nothing is queued.
      const { secret: added } = await api("/account/model-secrets", {
        method: "POST",
        body: { name: "ANTHROPIC_API_KEY", value: `${secret}-old` },
        status: 201,
      });
      assert.equal((await api("/runtimes/discovery", { workspace: ws.slug })).discovery, null);

      const worker = identity();
      await heartbeat(worker);
      // A new name changes no model.
      await api(`/account/model-secrets/${added.id}`, { method: "PATCH", body: { label: "Work" } });
      assert.equal((await api("/runtimes/discovery", { workspace: ws.slug })).discovery, null);
      await api(`/account/model-secrets/${added.id}`, { method: "PATCH", body: { value: secret } });
      const { discovery } = await api("/runtimes/discovery", { workspace: ws.slug });
      assert.equal(discovery.status, "queued");
      assert.equal(discovery.trigger, "secrets");

      const claimed = await claimCheck(worker, discovery.id);
      const job = await runner(discovery.id, "", { token: claimed.token });
      assert.equal(job.data.discovery.modelSecrets.ANTHROPIC_API_KEY, secret);

      // A running check may have read the old secrets: a change queues another.
      await api(`/account/model-secrets/${added.id}`, { method: "DELETE", status: 204 });
      const next = (await api("/runtimes/discovery", { workspace: ws.slug })).discovery;
      assert.notEqual(next.id, discovery.id);
      assert.equal(next.trigger, "secrets");
      await claimCheck(worker, next.id);
      for (const id of [discovery.id, next.id]) {
        const row = await checkRow(id);
        await workerRequest(`/sandboxes/${id}/exited`, { ...worker, attempt: row.dispatch_attempts, stage: "run" });
      }
    });

    await t.test("an older runner that says nothing about endpoints is told apart from a slow one", async () => {
      const ws = await workspace();
      await allWorkersOffline();
      const worker = identity();
      await heartbeat(worker);
      // One that runs when the secret is added has nothing to say about it.
      const { discovery: before } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });
      const { token: early } = await claimCheck(worker, before.id);
      assert.equal((await runner(before.id, "", { token: early })).data.discovery.modelEndpoints, undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const { secret } = await api("/account/model-secrets", {
        method: "POST",
        body: { name: "VERCEL_TOKEN_PASS_API_KEY", value: `vck_${randomUUID()}` },
        status: 201,
      });
      const endpoint = async () => (await api("/account/model-secrets")).secrets.find(({ id }) => id === secret.id).endpoint;
      const { runtimes } = await api("/runtimes");
      const report = { runtimes: runtimes.map(({ id, models }) => ({ id, models })) };
      assert.equal((await runner(before.id, "/runtimes", { token: early, method: "POST", body: report })).status, 204);
      assert.deepEqual([(await endpoint()).models, (await endpoint()).error], [null, null]);
      const answer = async (check, body) => {
        const { token } = await claimCheck(worker, check.id);
        const job = await runner(check.id, "", { token });
        assert.equal(job.data.discovery.modelEndpoints[0].id, secret.id);
        assert.equal((await runner(check.id, "/runtimes", { token, method: "POST", body })).status, 204);
        return job.data.discovery.modelEndpoints[0];
      };
      const anHourLater = () => sql`update model_discoveries set created_at = created_at - 3600000 where user_id = ${userIds.at(-1)}`;

      const { discovery } = await api("/runtimes/discovery", { workspace: ws.slug });
      const { baseUrl: url } = await answer(discovery, report);
      const unread = await endpoint();
      assert.equal(unread.models, 0);
      assert.match(unread.error, /older version of ApexBuild/);

      // Not again at once, but later, although the catalog is fresh: also by looking at Settings.
      assert.equal((await api("/runtimes/discovery", { workspace: ws.slug })).discovery.id, discovery.id);
      await anHourLater();
      await sql`update workers set started_at = now() - 7200000`;
      await endpoint();
      const { discovery: next } = await api("/runtimes/discovery", { workspace: ws.slug });
      assert.notEqual(next.id, discovery.id);
      assert.equal(next.trigger, "auto");
      await answer(next, { ...report, endpoints: [{ id: secret.id, baseUrl: url, models: [{ id: "zai/glm-5.4", name: "GLM 5.4" }] }] });
      assert.deepEqual(await endpoint(), { baseUrl: url, api: "responses", models: 1, error: null });

      // An older runner read that: again with a newer one, although the catalog is fresh.
      await anHourLater();
      await sql`update workers set started_at = now() - 7200000`;
      const { discovery: again } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.deepEqual([again.status, again.trigger], ["queued", "auto"]);
      const read = { id: secret.id, baseUrl: url, reader: ENDPOINT_READER };
      const glm = { id: "zai/glm-5.4", name: "GLM 5.4", efforts: ["low", "max"] };
      await answer(again, { ...report, endpoints: [{ ...read, models: [glm] }] });
      const levels = async () =>
        (await api("/runtimes")).runtimes.find(({ id }) => id === "pi-coding-agent").models.find(({ id }) => id === "vercel-token-pass#zai/glm-5.4").thinking?.levels;
      assert.deepEqual(await levels(), ["low", "max"]);
      // What began before the update reports as before, and doesn't undo it.
      for (const old of [{ models: [{ id: glm.id, name: glm.name }] }, { error: "No." }]) {
        const { discovery: late } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });
        await answer(late, { ...report, endpoints: [{ id: secret.id, baseUrl: url, ...old }] });
        assert.deepEqual([await levels(), (await endpoint()).error], [["low", "max"], null]);
      }

      // To a key for the pass alone Vercel lists the pass's models, also ones not known here; to any other key everything.
      const list = [{ id: "zai/glm-5.4", name: "GLM 5.4" }, { id: "zai/glm-9-fast", name: "GLM 9 Fast" }];
      for (const [more, models] of [[{ planOnly: true }, 2], [{}, 1]]) {
        const { discovery: forced } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });
        await answer(forced, { ...report, endpoints: [{ ...read, models: list, ...more }] });
        assert.equal((await endpoint()).models, models);
      }

      // Everything is read: nothing to do.
      await anHourLater();
      const idle = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: {} });
      assert.equal(idle.discovery.status, "completed");
      assert.equal(idle.discovery.trigger, "manual", "the last one, no new one");
    });

    await t.test("a check no worker claims fails after the queue timeout", { skip: QUEUE_TIMEOUT_MS > 10_000 }, async () => {
      const ws = await workspace();
      await allWorkersOffline();
      const { discovery } = await api("/runtimes/discovery", { workspace: ws.slug, method: "POST", body: { force: true } });
      assert.equal(discovery.status, "queued");
      const failed = await waitFor(
        "the check to fail",
        async () => {
          const latest = (await api("/runtimes/discovery", { workspace: ws.slug })).discovery;
          return latest.status === "failed" && latest;
        },
        QUEUE_TIMEOUT_MS + 10_000
      );
      assert.equal(failed.error, "No worker picked up the model check.");
    });
  } finally {
    if (workspaceIds.length) {
      await sql.begin(async (tx) => {
        await tx`delete from sessions where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from agents where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from workspaces where id in ${tx(workspaceIds)}`;
      });
    }
    // Model checks and secrets go with their user.
    if (userIds.length) await sql`delete from users where id in ${sql(userIds)}`;
  }
});
