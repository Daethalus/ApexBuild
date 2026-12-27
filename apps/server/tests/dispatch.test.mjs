import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Dispatch integration tests. Run against the test server (`npm run dev:test`,
// test database migrated with `npm run db:test`) *without* a worker, with
// APEX_WORKER_TOKEN set for the app and the timeouts shortened
// (APEX_QUEUE_CHECK_MS, APEX_PROVISION_LEASE_MS, APEX_WORKER_LEASE_MS,
// APEX_CLAIM_ACK_MS, APEX_CLAIM_WAIT_MS). The scenarios assume sandbox
// spawning is enabled; to exercise the local-only gate, start the server with
// APEX_DISABLE_SANDBOXES=1 and APEX_TEST_DISABLE_SANDBOXES=refused, and the
// gate's scenario below takes its refused branch. The sandbox-only gate is the
// same with APEX_REQUIRE_SANDBOXES=1 and APEX_TEST_REQUIRE_SANDBOXES=refused.
//
//   APEX_WORKER_TOKEN=test-token APEX_QUEUE_TIMEOUT_MS=3000 \
//   APEX_CLAIM_ACK_MS=1000 APEX_WORKER_LEASE_MS=2000 \
//   npm run dev:test -w app
//   APEX_TEST_URL=http://localhost:3001 APEX_WORKER_TOKEN=test-token \
//   npm run test:dispatch -w app
const { baseUrl, workerToken } = await startTestServer();

const QUEUE_CHECK_MS = Number(process.env.APEX_QUEUE_CHECK_MS ?? 5_000);
const CLAIM_ACK_MS = Number(process.env.APEX_CLAIM_ACK_MS ?? 15_000);
const WORKER_LEASE_MS = Number(process.env.APEX_WORKER_LEASE_MS ?? 30_000);

test("dispatch", { timeout: 240_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;
  let userId;

  async function api(path, { workspace, method = "GET", body, status = 200, cookie = authCookie } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, response };
  }

  async function workerRequest(path, body, token = workerToken, signal) {
    const response = await fetch(new URL(`/api/worker${path}`, baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      ...(signal && { signal }),
    });
    const data = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    return { status: response.status, data };
  }


  async function signUpForTests() {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name: "Integration test",
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
    const cookie = setCookie.split(";")[0];
    const { user } = JSON.parse(text);
    return { cookie, userId: user.id };
  }

  async function fixture() {
    const { data } = await api("/workspaces", {
      method: "POST",
      body: { name: `Dispatch test ${randomUUID()}` },
      status: 201,
    });
    const workspace = data.workspace.slug;
    workspaceIds.push(data.workspace.id);
    const { data: runtimes } = await api("/runtimes");
    const runtime = runtimes.runtimes.find((item) => item.id === "scripted") ?? runtimes.runtimes[0];
    assert.ok(runtime, "At least one runtime is required");
    const { data: created } = await api("/agents", {
      workspace,
      method: "POST",
      body: {
        name: "Dispatch manager",
        role: "manager",
        instructions: "Dispatch test agent.",
        runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }],
      },
      status: 201,
    });
    return { workspace, manager: created.agent };
  }

  async function queuedRun({ workspace, manager }) {
    const { data: created } = await api("/sessions", {
      workspace,
      method: "POST",
      body: { title: `Dispatch ${randomUUID()}` },
      status: 201,
    });
    const sessionId = created.session.id;
    const { data } = await api(`/sessions/${sessionId}/runs`, {
      workspace,
      method: "POST",
      body: { agentId: manager.id, message: "Hello." },
      status: 202,
    });
    return { runId: data.run.id, sessionId };
  }

  /** A queued run of the test user's director, anchored to a fixture's workspace. */
  async function directorRun() {
    const { data: runtimes } = await api("/runtimes");
    const runtime = runtimes.runtimes.find((item) => item.id === "scripted") ?? runtimes.runtimes[0];
    await api("/director", {
      method: "PATCH",
      body: { runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }] },
    });
    const { data: created } = await api("/director/sessions", { method: "POST", status: 201 });
    const sessionId = created.session.id;
    const { data } = await api(`/director/sessions/${sessionId}/runs`, {
      method: "POST",
      body: { message: "Hello." },
      status: 202,
    });
    return { runId: data.run.id, sessionId };
  }

  const identity = (workerId = `w-${randomUUID()}`, instanceId = randomUUID()) => ({
    workerId,
    instanceId,
  });

  async function claim(id, slots = 1, provider = "test", isolation = "container", sandbox = true) {
    return workerRequest("/claim", { ...id, slots, provider, isolation, sandbox });
  }

  async function heartbeat(id, sandboxes = [], isolation = "container", sandbox = true) {
    return workerRequest("/heartbeat", {
      ...id,
      provider: "test",
      isolation,
      sandbox,
      slots: 4,
      sandboxes,
    });
  }

  /**
   * A claim that can't take anything long-polls until the wait ends, so end it
   * from the client once the backend has had its chance to mismatch. What
   * matters is what the run rows say afterwards.
   */
  async function claimEndingInAbort(id, provider, isolation, sandbox, ms = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      await workerRequest("/claim", { ...id, slots: 1, provider, isolation, sandbox }, workerToken, controller.signal);
    } catch {
      // The client aborted the long-poll.
    } finally {
      clearTimeout(timer);
    }
  }

  async function exited(id, runId, attempt, stage, reason) {
    return workerRequest(`/sandboxes/${encodeURIComponent(runId)}/exited`, {
      ...id,
      attempt,
      stage,
      ...(reason ? { reason } : {}),
    });
  }

  async function runRow(runId) {
    return (await sql`select * from runs where id = ${runId}`)[0];
  }

  async function removeWorkspaces(ids) {
    if (!ids.length) return;
    await sql.begin(async (tx) => {
      // Workspaces have no cascading FK from sessions, tasks or agents.
      await tx`delete from sessions where workspace_id in ${tx(ids)}`;
      await tx`delete from tasks where workspace_id in ${tx(ids)}`;
      await tx`delete from agents where workspace_id in ${tx(ids)}`;
      await tx`delete from workspaces where id in ${tx(ids)}`;
    });
  }

  async function scenario(name, fn) {
    return t.test(name, async () => {
      const created = workspaceIds.length;
      try {
        await fn();
      } finally {
        // Runs are claimed globally, so a finished scenario must not leave
        // queued runs behind for the next one.
        await removeWorkspaces(workspaceIds.splice(created)).catch(() => {});
      }
    });
  }

  function waitFor(label, fn, timeout = 20_000) {
    const deadline = Date.now() + timeout;
    return (async () => {
      while (Date.now() < deadline) {
        const value = await fn();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`Timed out waiting for ${label}`);
    })();
  }

  ({ cookie: authCookie, userId } = await signUpForTests());
  // The Workers list is Server settings: only a server admin reads or changes it.
  await sql`update users set server_admin = true where id = ${userId}`;

  try {
    await scenario("a wrong worker token gets 401", async () => {
      const res = await workerRequest("/claim", { ...identity(), slots: 1 }, "wrong");
      assert.equal(res.status, 401);
    });

    await scenario("a claim returns a queued run and a token that works on the runner API", async () => {
      const f = await fixture();
      const first = await queuedRun(f);
      const second = await queuedRun(f);
      const id = identity();

      const claimed = await claim(id, 1);
      assert.equal(claimed.status, 200);
      assert.equal(claimed.data.runs.length, 1);
      const run = claimed.data.runs[0];
      assert.ok([first.runId, second.runId].includes(run.runId));
      // The provider keys session data by this; it must be the run's session.
      const sessions = new Map([
        [first.runId, first.sessionId],
        [second.runId, second.sessionId],
      ]);
      assert.equal(run.sessionId, sessions.get(run.runId));
      assert.equal(run.attempt, 1);
      assert.ok(run.token);
      assert.ok(run.timeoutMs > 0);

      const again = await claim(id, 5);
      assert.equal(again.status, 200);
      assert.equal(again.data.runs.length, 1);
      assert.notEqual(again.data.runs[0].runId, run.runId);

      const assignment = await fetch(
        new URL(`/api/runner/runs/${encodeURIComponent(run.runId)}`, baseUrl),
        { headers: { Authorization: `Bearer ${run.token}` } }
      );
      assert.equal(assignment.status, 200);
      const body = await assignment.json();
      // The Workers page is the server's, so each run says which workspace it is in.
      const listed = (await api("/workers")).data;
      const active = listed.active.find((item) => item.runId === run.runId);
      assert.ok(active, "the claimed run is listed as active");
      assert.equal(active.workspace.slug, f.workspace);
      assert.ok(active.session.title);
      assert.equal(body.assignment.runId, run.runId);
      assert.equal(body.assignment.isolation, "container");
      assert.match(body.assignment.environment, /You run in a sandbox/);
    });

    await scenario("a claim records provider and isolation on the run and the worker", async () => {
      const f = await fixture();
      const { runId } = await queuedRun(f);
      const id = identity();
      const claimed = await claim(id, 1, "test-provider", "vm");
      assert.equal(claimed.status, 200);
      assert.equal(claimed.data.runs[0]?.runId, runId);
      const row = await runRow(runId);
      assert.equal(row.isolation, "vm");
      const [worker] = await sql`select * from workers where id = ${id.workerId}`;
      assert.equal(worker.provider, "test-provider");
      assert.equal(worker.isolation, "vm");
    });

    await scenario("a worker removed from the list is back when it reports again", async () => {
      const id = identity();
      assert.equal((await heartbeat(id)).status, 200);
      const listed = async () =>
        (await api("/workers")).data.workers.some((worker) => worker.id === id.workerId);
      assert.equal(await listed(), true);

      await api(`/workers/${encodeURIComponent(id.workerId)}`, {
        method: "DELETE",
        status: 204,
      });
      const removed = await api("/workers");
      assert.equal(
        removed.data.workers.some((worker) => worker.id === id.workerId),
        false,
        "a removed worker is not listed"
      );
      assert.equal(removed.data.hidden, 1, "the list counts it as hidden");

      // Not a block: its next report puts it back on the list.
      assert.equal((await heartbeat(id)).status, 200);
      assert.equal(await listed(), true);
      assert.equal((await api("/workers")).data.hidden, 0);

      // A worker the backend never saw can't be removed.
      await api(`/workers/${encodeURIComponent(`w-${randomUUID()}`)}`, {
        method: "DELETE",
        status: 404,
      });
    });

    await scenario("the list is the server's, but its runs are the admin's workspaces'", async () => {
      const f = await fixture();
      const { runId } = await queuedRun(f);

      // Another account's workspace is not the admin's to see, though both
      // workspaces' runs go through the same workers.
      const other = await signUpForTests();
      const { data: made } = await api("/workspaces", {
        cookie: other.cookie,
        method: "POST",
        body: { name: `Dispatch other ${randomUUID()}` },
        status: 201,
      });
      workspaceIds.push(made.workspace.id);
      const { data: runtimes } = await api("/runtimes", { cookie: other.cookie });
      const runtime = runtimes.runtimes.find((item) => item.id === "scripted") ?? runtimes.runtimes[0];
      const { data: created } = await api("/agents", {
        cookie: other.cookie,
        workspace: made.workspace.slug,
        method: "POST",
        body: {
          name: "Other manager",
          role: "manager",
          instructions: "Dispatch test agent.",
          runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }],
        },
        status: 201,
      });
      const { data: own } = await api("/sessions", {
        cookie: other.cookie,
        workspace: made.workspace.slug,
        method: "POST",
        body: { title: `Dispatch other ${randomUUID()}` },
        status: 201,
      });
      const { data: queued } = await api(`/sessions/${own.session.id}/runs`, {
        cookie: other.cookie,
        workspace: made.workspace.slug,
        method: "POST",
        body: { agentId: created.agent.id, message: "Hello." },
        status: 202,
      });

      const listed = (await api("/workers")).data;
      const runIds = [...listed.active, ...listed.recent].map((worker) => worker.runId);
      assert.ok(runIds.includes(runId), "the admin's workspace's run is listed");
      assert.equal(
        runIds.includes(queued.run.id),
        false,
        "a workspace the admin isn't in has no run in the list"
      );
      assert.equal(
        listed.workspaces.some((entry) => entry.workspace.slug === made.workspace.slug),
        false,
        "and no entry of its own"
      );

      // Leave no queued run behind for the later scenarios' claims.
      await sql`delete from runs where id in (${runId}, ${queued.run.id})`;
    });

    await scenario("a requeued run loses its isolation until the next claim", async () => {
      const f = await fixture();
      const { runId } = await queuedRun(f);
      const id = identity();
      await claim(id, 1, "test", "container");
      assert.equal((await runRow(runId)).isolation, "container");
      assert.equal((await exited(id, runId, 1, "create", "retry")).status, 204);
      assert.equal((await runRow(runId)).isolation, null);
      const second = await claim(id, 1, "test", "vm");
      assert.equal(second.data.runs[0]?.attempt, 2);
      assert.equal((await runRow(runId)).isolation, "vm");
    });

    await scenario("the production gate decides whether unsandboxed workers may run", async () => {
      // The app's environment decides (APEX_ALLOW_UNSANDBOXED_WORKERS, or
      // NODE_ENV=production under `next start`), and this process can't see
      // it. APEX_TEST_UNSANDBOXED=refused|allowed requires one outcome;
      // without it either is accepted, and the rest is checked against what
      // the app did.
      const expected = process.env.APEX_TEST_UNSANDBOXED;
      const f = await fixture();
      const { runId } = await queuedRun(f);
      const id = identity();
      const claimed = await claim(id, 1, "test", "none");
      if (expected) {
        assert.equal(claimed.status, expected === "refused" ? 403 : 200);
      } else {
        assert.ok([200, 403].includes(claimed.status), `unexpected status ${claimed.status}`);
      }
      const denied = claimed.status === 403;
      if (denied) {
        assert.match(claimed.data.error, /unsandboxed workers/);
        const beat = await heartbeat(id, [], "none");
        assert.equal(beat.status, 403);
        assert.match(beat.data.error, /unsandboxed workers/);
        assert.equal((await runRow(runId)).worker_id, null, "a refused worker holds no run");
      } else {
        assert.equal(claimed.data.runs[0]?.runId, runId);
        const assignment = await fetch(
          new URL(`/api/runner/runs/${encodeURIComponent(runId)}`, baseUrl),
          { headers: { Authorization: `Bearer ${claimed.data.runs[0].token}` } }
        );
        const body = await assignment.json();
        assert.equal(body.assignment.isolation, "none");
        assert.match(body.assignment.environment, /not in a sandbox/);
      }
    });

    await scenario(
      "the local-only gate decides whether a worker that creates sandbox machines may connect",
      async () => {
        // Like the production gate above, the app's environment decides
        // (APEX_DISABLE_SANDBOXES=1), and this process can't see it.
        // APEX_TEST_DISABLE_SANDBOXES=refused|allowed requires one outcome;
        // without it either is accepted, and the rest is checked against what
        // the app did.
        const expected = process.env.APEX_TEST_DISABLE_SANDBOXES;
        const f = await fixture();
        const { runId } = await queuedRun(f); // the default manager asks for a sandbox
        const id = identity();
        const claimed = await claim(id, 1, "railway", "vm", true);
        if (expected) {
          assert.equal(claimed.status, expected === "refused" ? 403 : 200);
        } else {
          assert.ok([200, 403].includes(claimed.status), `unexpected status ${claimed.status}`);
        }
        if (claimed.status === 403) {
          assert.match(claimed.data.error, /APEX_DISABLE_SANDBOXES/);
          const beat = await heartbeat(id, [], "vm", true);
          assert.equal(beat.status, 403);
          assert.match(beat.data.error, /APEX_DISABLE_SANDBOXES/);
          const row = await runRow(runId);
          assert.equal(row.worker_id, null, "a refused worker holds no run");
          assert.equal(row.sandbox, false, "a local-only deployment queues every run as shared");
          // The queued run is still claimable by a worker that runs beside itself.
          const shared = identity();
          const local = await claim(shared, 1, "local", "container", false);
          assert.equal(local.status, 200);
          assert.equal(local.data.runs[0]?.runId, runId);
        } else {
          assert.equal(claimed.data.runs[0]?.runId, runId);
          assert.equal((await runRow(runId)).sandbox, true, "the run keeps what the agent said");
        }
      }
    );

    await scenario(
      "the sandbox-only gate decides whether a worker that runs beside itself may connect",
      async () => {
        // The app's environment decides (APEX_REQUIRE_SANDBOXES=1).
        // APEX_TEST_REQUIRE_SANDBOXES=refused|allowed requires one outcome;
        // without it either is accepted, and the rest is checked against what
        // the app did.
        const expected = process.env.APEX_TEST_REQUIRE_SANDBOXES;
        const f = await fixture();
        // Unchecking the box can't take an agent out of a sandbox-only server.
        const { data: list } = await api("/agents", { workspace: f.workspace });
        const manager = list.agents.find((a) => a.role === "manager");
        const { data: patched } = await api(`/agents/${manager.id}`, {
          workspace: f.workspace,
          method: "PATCH",
          body: { sandbox: false },
        });
        const { runId } = await queuedRun(f);
        const id = identity();
        const claimed = await claim(id, 1, "local", "container", false);
        if (expected) {
          assert.equal(claimed.status, expected === "refused" ? 403 : 200);
        } else {
          assert.ok([200, 403].includes(claimed.status), `unexpected status ${claimed.status}`);
        }
        if (claimed.status === 403) {
          assert.match(claimed.data.error, /APEX_REQUIRE_SANDBOXES/);
          const beat = await heartbeat(id, [], "container", false);
          assert.equal(beat.status, 403);
          assert.match(beat.data.error, /APEX_REQUIRE_SANDBOXES/);
          assert.equal(patched.agent.sandbox, true, "the agent reports what happens: a sandbox");
          const row = await runRow(runId);
          assert.equal(row.worker_id, null, "a refused worker holds no run");
          assert.equal(row.sandbox, true, "a sandbox-only deployment queues every run in a sandbox");
          // A worker that creates a machine per run takes it.
          const machine = await claim(identity(), 1, "railway", "vm", true);
          assert.equal(machine.status, 200);
          assert.equal(machine.data.runs[0]?.runId, runId);
        } else {
          assert.equal(claimed.data.runs[0]?.runId, runId);
          assert.equal((await runRow(runId)).sandbox, false, "the run keeps what the agent said");
        }
      }
    );

    await scenario("a run of an agent that doesn't ask for a sandbox is claimed only by a shared worker", async () => {
      const f = await fixture();
      // Uncheck the default manager's "Runs in a sandbox".
      const { data: list } = await api("/agents", { workspace: f.workspace });
      const manager = list.agents.find((a) => a.role === "manager");
      await api(`/agents/${manager.id}`, {
        workspace: f.workspace,
        method: "PATCH",
        body: { sandbox: false },
      });
      const { runId } = await queuedRun(f);
      assert.equal((await runRow(runId)).sandbox, false, "the run keeps what the agent said");

      // A worker that creates a sandbox per run never takes it.
      const sandboxWorker = identity();
      await claimEndingInAbort(sandboxWorker, "railway", "vm", true);
      assert.equal((await runRow(runId)).worker_id, null, "a sandbox worker doesn't claim a shared run");

      // A shared worker does, and the worker row records what it offers.
      const shared = identity();
      const claimed = await claim(shared, 1, "local", "container", false);
      assert.equal(claimed.status, 200);
      assert.equal(claimed.data.runs[0]?.runId, runId);
      assert.equal((await runRow(runId)).worker_id, shared.workerId);
      const [sharedRow] = await sql`select * from workers where id = ${shared.workerId}`;
      assert.equal(sharedRow.sandbox, false);
      const [sandboxRow] = await sql`select * from workers where id = ${sandboxWorker.workerId}`;
      assert.equal(sandboxRow.sandbox, true);
    });

    await scenario("a run that asks for a sandbox is not claimed by a shared worker", async () => {
      const f = await fixture();
      const { runId } = await queuedRun(f); // the default manager asks for one
      assert.equal((await runRow(runId)).sandbox, true);

      const shared = identity();
      await claimEndingInAbort(shared, "local", "container", false);
      assert.equal((await runRow(runId)).worker_id, null, "a shared worker doesn't claim a sandbox run");

      const sandboxWorker = identity();
      const claimed = await claim(sandboxWorker, 1, "railway", "vm", true);
      assert.equal(claimed.status, 200);
      assert.equal(claimed.data.runs[0]?.runId, runId);
    });

    await scenario("a director run goes to a sandbox worker while no shared worker is online", async () => {
      await fixture(); // the director session's anchor workspace
      const { runId } = await directorRun();
      const queued = await runRow(runId);
      assert.equal(queued.sandbox, false, "a director never asks for a sandbox machine");
      assert.equal(queued.assignment.role, "director");

      // Earlier scenarios' shared workers would count as online for a lease.
      await sql`update workers set last_seen_at = now() - 86400000
                where sandbox = false or isolation = 'none'`;

      // A shared worker is online: the director's run waits for it, and a
      // sandbox worker leaves it alone (no VM for a run that needs none).
      const shared = identity();
      assert.equal((await heartbeat(shared, [], "container", false)).status, 200);
      const sandboxWorker = identity();
      await claimEndingInAbort(sandboxWorker, "railway", "vm", true);
      assert.equal(
        (await runRow(runId)).worker_id,
        null,
        "a sandbox worker doesn't take a director run a shared worker can take"
      );

      // A draining shared worker takes nothing, so it doesn't hold the run back.
      await sql`update workers set draining = true where id = ${shared.workerId}`;
      const claimed = await claim(sandboxWorker, 1, "railway", "vm", true);
      assert.equal(claimed.status, 200);
      assert.equal(claimed.data.runs[0]?.runId, runId, "the sandbox worker takes the director run");
      const row = await runRow(runId);
      assert.equal(row.worker_id, sandboxWorker.workerId);
      assert.equal(row.isolation, "vm");
      assert.equal(row.sandbox, false, "the run keeps what it asked for");

      const assignment = await fetch(new URL(`/api/runner/runs/${encodeURIComponent(runId)}`, baseUrl), {
        headers: { Authorization: `Bearer ${claimed.data.runs[0].token}` },
      });
      assert.equal(assignment.status, 200);
      const body = await assignment.json();
      assert.equal(body.assignment.role, "director");
      assert.equal(body.assignment.git, null);
      assert.match(body.assignment.environment, /sandbox machine of your own/);

      // The Workers page doesn't call a run with a machine of its own "Shared".
      const listed = (await api("/workers")).data;
      const active = listed.active.find((item) => item.runId === runId);
      assert.ok(active, "the claimed director run is listed as active");
      assert.equal(active.sandbox, true);
    });

    await scenario("a worker that is no sandbox claims every run, development style", async () => {
      // Isolation "none" is the development provider on a laptop: it has no
      // sandbox to violate, so it takes whatever is queued and the runner
      // guards the agent. Production refuses it unless the operator opted in,
      // so this claim may be 403 there.
      const f = await fixture();
      const { runId } = await queuedRun(f); // the default manager asks for a sandbox
      const id = identity();
      const claimed = await claim(id, 1, "local", "none", false);
      if (claimed.status === 403) {
        assert.match(claimed.data.error, /unsandboxed workers/);
      } else {
        assert.equal(claimed.status, 200);
        assert.equal(claimed.data.runs[0]?.runId, runId);
        assert.equal((await runRow(runId)).isolation, "none");
      }
    });

    await scenario("a claim without the sandbox field counts as offering sandboxes", async () => {
      await fixture();
      const id = identity();
      const response = await workerRequest("/claim", { ...id, slots: 1, provider: "old", isolation: "container" });
      assert.equal(response.status, 200);
      const [worker] = await sql`select * from workers where id = ${id.workerId}`;
      assert.equal(worker.sandbox, true);
      assert.equal(worker.provider, "old");
    });

    await scenario("a pending long-poll wakes when a run is queued", async () => {
      const f = await fixture();
      const id = identity();
      const pending = claim(id, 1);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const started = Date.now();
      const { runId } = await queuedRun(f);
      const claimed = await pending;
      assert.equal(claimed.status, 200);
      assert.equal(claimed.data.runs[0]?.runId, runId);
      assert.ok(Date.now() - started < 10_000, "the claim should answer as soon as a run is queued");
    });

    await scenario("an unacknowledged claim is requeued and its old token gets 404", async () => {
      const f = await fixture();
      const { runId } = await queuedRun(f);
      const id = identity();
      const claimed = await claim(id, 1);
      const attempt = claimed.data.runs[0].attempt;
      const token = claimed.data.runs[0].token;

      await new Promise((resolve) => setTimeout(resolve, CLAIM_ACK_MS + 1_500));
      const beat = await heartbeat(id, []);
      assert.equal(beat.status, 200);

      const stale = await fetch(
        new URL(`/api/runner/runs/${encodeURIComponent(runId)}`, baseUrl),
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(stale.status, 404);

      const again = await claim(id, 1);
      assert.equal(again.status, 200);
      assert.equal(again.data.runs[0]?.runId, runId);
      assert.ok(again.data.runs[0].attempt > attempt);
    });

    await scenario("exited with stage create requeues, then fails with the reason", async () => {
      const f = await fixture();
      const { runId } = await queuedRun(f);
      const id = identity();

      const first = await claim(id, 1);
      assert.equal(first.data.runs[0]?.runId, runId);
      assert.equal(first.data.runs[0].attempt, 1);
      assert.equal((await exited(id, runId, 1, "create", "image missing")).status, 204);
      assert.ok((await runRow(runId)).worker_id === null, "the run is requeued");

      const second = await claim(id, 1);
      assert.equal(second.data.runs[0]?.runId, runId);
      assert.equal(second.data.runs[0].attempt, 2);
      assert.equal((await exited(id, runId, 2, "create", "still broken")).status, 204);
      const row = await waitFor("the failed run", async () => {
        const current = await runRow(runId);
        return current.status === "failed" ? current : null;
      });
      assert.match(row.error, /still broken/);
    });

    await scenario("exited with stage run fails an active run and does nothing after run-finished", async () => {
      const f = await fixture();
      const first = await queuedRun(f);
      const id = identity();
      const claimed = await claim(id, 1);
      const token = claimed.data.runs[0].token;
      assert.equal(claimed.data.runs[0].runId, first.runId);
      await fetch(new URL(`/api/runner/runs/${encodeURIComponent(first.runId)}`, baseUrl), {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal((await exited(id, first.runId, 1, "run", "the runner crashed")).status, 204);
      const failed = await waitFor("the failed run", async () => {
        const row = await runRow(first.runId);
        return row.status === "failed" ? row : null;
      });
      assert.match(failed.error, /the runner crashed/);

      const second = await queuedRun(f);
      const claimedAgain = await claim(id, 1);
      const secondToken = claimedAgain.data.runs[0].token;
      assert.equal(claimedAgain.data.runs[0].runId, second.runId);
      const finished = await fetch(
        new URL(`/api/runner/runs/${encodeURIComponent(second.runId)}/events`, baseUrl),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${secondToken}`,
          },
          body: JSON.stringify({ events: [{ type: "run-finished", status: "completed", seq: 1 }] }),
        }
      );
      assert.equal(finished.status, 200);
      assert.equal((await exited(id, second.runId, 1, "run", "late exit")).status, 204);
      assert.equal((await runRow(second.runId)).status, "completed");
    });

    await scenario("a run cancelled while provisioning is closed and listed in destroy", async () => {
      const f = await fixture();
      const { runId } = await queuedRun(f);
      const id = identity();
      const claimed = await claim(id, 1);
      assert.equal(claimed.data.runs[0]?.runId, runId);

      await api(`/runs/${runId}/cancel`, { workspace: f.workspace, method: "POST", status: 202 });
      const beat = await heartbeat(id, [{ runId, attempt: 1, state: "creating" }]);
      assert.equal(beat.status, 200);
      assert.deepEqual(beat.data.destroy, [{ runId, attempt: 1 }]);
    });

    await scenario("a run whose session was deleted is listed in destroy", async () => {
      const f = await fixture();
      const { runId, sessionId } = await queuedRun(f);
      const id = identity();
      await claim(id, 1);
      await api(`/sessions/${sessionId}`, { workspace: f.workspace, method: "DELETE", status: 204 });
      const beat = await heartbeat(id, [{ runId, attempt: 1, state: "creating" }]);
      assert.equal(beat.status, 200);
      assert.deepEqual(beat.data.destroy, [{ runId, attempt: 1 }]);
    });

    await scenario("a run nobody claims keeps waiting, says why, and the claim clears it", async () => {
      const f = await fixture();
      const { runId, sessionId } = await queuedRun(f);
      const activeRun = async () =>
        (await sql`select active_run from sessions where id = ${sessionId}`)[0].active_run;
      const noticed = await waitFor(
        "the waiting notice",
        async () => {
          const current = await activeRun();
          return current?.id === runId && current.waiting ? current : null;
        },
        QUEUE_CHECK_MS + 10_000
      );
      assert.equal(noticed.status, "queued");
      assert.match(noticed.waiting, /queued and starts|Waiting for/);

      // Well past several checks, and the old two-minute queue timeout's
      // shortened test value: still queued, never failed.
      await new Promise((resolve) => setTimeout(resolve, Math.max(QUEUE_CHECK_MS * 2, 4_000)));
      const row = await runRow(runId);
      assert.equal(row.status, "queued");
      assert.equal(row.error, null);

      const claimed = await claim(identity(), 1);
      assert.equal(claimed.data.runs[0]?.runId, runId);
      const cleared = await activeRun();
      assert.equal(cleared.id, runId);
      assert.equal(cleared.waiting, undefined, "the claim clears the notice");
    });

    await scenario("a waiting director run counts sandbox workers while no shared worker is online", async () => {
      await fixture();
      const { runId, sessionId } = await directorRun();
      const waiting = async () => {
        const [session] = await sql`select active_run from sessions where id = ${sessionId}`;
        return session.active_run?.id === runId ? session.active_run.waiting ?? "" : "";
      };
      // No worker at all: the notice doesn't ask for a shared one.
      await sql`update workers set last_seen_at = now() - 86400000`;
      const none = await waitFor(
        "the no-worker notice",
        async () => {
          const text = await waiting();
          return text.startsWith("No ") ? text : null;
        },
        QUEUE_CHECK_MS + 10_000
      );
      assert.equal(none, "No worker is online. It's queued and starts as soon as one connects.");

      // A sandbox worker is online, and would take it at its next claim.
      const sandboxWorker = identity();
      assert.equal((await heartbeat(sandboxWorker, [], "vm", true)).status, 200);
      const counted = await waitFor(
        "the sandbox worker counted",
        async () => {
          await sql`update workers set last_seen_at = now() where id = ${sandboxWorker.workerId}`;
          const text = await waiting();
          return text && !text.startsWith("No ") ? text : null;
        },
        QUEUE_CHECK_MS + 10_000
      );
      assert.match(counted, /Waiting for a|worker slots? (is|are) in use/);
      assert.equal((await runRow(runId)).status, "queued");
    });

    await scenario("a run waiting on full workers says every slot is in use", async () => {
      const f = await fixture();
      const full = identity();
      const reported = await workerRequest("/heartbeat", {
        ...full,
        provider: "test",
        isolation: "container",
        sandbox: true,
        slots: 2,
        sandboxes: [],
      });
      assert.equal(reported.status, 200);
      const { runId, sessionId } = await queuedRun(f);
      const slotsNotice =
        /^All \d+ worker slots are in use(, \d+ runs? (is|are) ahead of it)?\. It's queued and starts as soon as one frees up\.$/;
      const noticed = await waitFor(
        "the slots notice",
        async () => {
          // This worker stays online, and every online worker is full, while
          // the check comes round. Only `active` changes for the others:
          // moving their `last_seen_at` would hide dismissed ones again.
          await sql`update workers set last_seen_at = now() where id = ${full.workerId}`;
          await sql`update workers set active = slots where last_seen_at > now() - 60000`;
          const [session] = await sql`select active_run from sessions where id = ${sessionId}`;
          const current = session.active_run;
          return current?.id === runId && slotsNotice.test(current.waiting ?? "") ? current : null;
        },
        QUEUE_CHECK_MS + 10_000
      );
      assert.equal(noticed.status, "queued");
    });

    await scenario("lost workers requeue unattached runs and leave attached ones", async () => {
      const f = await fixture();
      const unattached = await queuedRun(f);
      const attached = await queuedRun(f);
      const id = identity();
      const first = await claim(id, 1);
      const second = await claim(id, 1);
      const byRun = new Map(first.data.runs.concat(second.data.runs).map((run) => [run.runId, run]));
      const attachedRun = byRun.get(attached.runId);
      const unattachedRun = byRun.get(unattached.runId);
      assert.ok(attachedRun && unattachedRun);
      await fetch(new URL(`/api/runner/runs/${encodeURIComponent(attached.runId)}`, baseUrl), {
        headers: { Authorization: `Bearer ${attachedRun.token}` },
      });

      await sql`update workers set last_seen_at = now() - (${WORKER_LEASE_MS / 1000 + 5} * 1000) where id = ${id.workerId}`;
      await waitFor("the unattached run to be requeued", async () => {
        const row = await runRow(unattached.runId);
        return row.worker_id === null;
      });
      const stillAttached = await runRow(attached.runId);
      assert.equal(stillAttached.worker_id, id.workerId);
      assert.equal(stillAttached.attached, true);
    });

    await scenario("a new instanceId takes the worker id over and the old one gets 409", async () => {
      const workerId = `w-${randomUUID()}`;
      const a = { workerId, instanceId: randomUUID() };
      const b = { workerId, instanceId: randomUUID() };
      assert.equal((await heartbeat(a)).status, 200);
      assert.equal((await heartbeat(b)).status, 200);
      assert.equal((await heartbeat(a)).status, 409);
      assert.equal((await claim(a, 1)).status, 409);
    });
  } finally {
    await removeWorkspaces(workspaceIds).catch(() => {});
    if (userId) await sql`delete from users where id = ${userId}`;
  }
});
