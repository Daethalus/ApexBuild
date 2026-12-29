// Whose work a worker takes (docs/architecture.md §5.7): one given to an
// organization claims only what its workspaces queue, a public one everybody's.
// Over HTTP, with this test as the worker processes, each with its own token.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

process.env.APEX_QUEUE_CHECK_MS = "200";
// Long enough that a claim which ends early was woken, not timed out.
process.env.APEX_CLAIM_WAIT_MS = "4000";
const { baseUrl, workerToken: builtInToken } = await startTestServer();

async function call(path, { method = "GET", body, headers = {}, signal } = {}) {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal,
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : undefined, response };
}

async function api(path, options = {}) {
  const { status = 200 } = options;
  const answer = await call(path, options);
  assert.equal(answer.status, status, `${options.method ?? "GET"} ${path}: ${JSON.stringify(answer.data)}`);
  return answer.data;
}

async function signUp(name) {
  const { data, response } = await call("/auth/register", {
    method: "POST",
    body: { email: `${randomUUID()}@example.com`, password: "test-password-123", name },
  });
  return { id: data.user.id, headers: { Cookie: response.headers.getSetCookie()[0].split(";")[0] } };
}

/** Someone with their own organization, and a workspace with an agent in it. */
async function person(name) {
  const user = await signUp(name);
  return { ...user, ...(await createWorkspace(user)) };
}

async function createWorkspace(user, organizationId) {
  const { workspace } = await api("/workspaces", {
    method: "POST",
    body: { name: `W ${randomUUID().slice(0, 8)}`, organizationId },
    headers: user.headers,
    status: 201,
  });
  const base = `/workspaces/${workspace.slug}`;
  await api(`${base}/agents`, {
    method: "POST",
    headers: user.headers,
    body: { name: "M", role: "manager", instructions: "x", runtimes: [{ runtime: "scripted", model: "scripted" }] },
    status: 201,
  });
  return { base, workspaceId: workspace.id, organizationId: workspace.organizationId };
}

const createOrganization = async (user, name) =>
  (await api("/organizations", { method: "POST", body: { name }, headers: user.headers, status: 201 })).organization;

const root = await signUp("Root");
await sql`update users set server_admin = true where id = ${root.id}`;
const ann = await person("Ann");
const ben = await person("Ben");

async function queueRun(owner) {
  const { session } = await api("/sessions", {
    method: "POST",
    body: { workspace: owner.workspaceId, title: "S" },
    headers: owner.headers,
    status: 201,
  });
  const { run } = await api(`/sessions/${session.id}/runs`, {
    method: "POST",
    body: { message: "Hello." },
    headers: owner.headers,
    status: 202,
  });
  return run.id;
}

/** A queued run of the user's director, whose session may be anchored to a workspace. */
async function queueDirectorRun(user, workspaceId = null) {
  const id = `run-${randomUUID()}`;
  const [{ id: sessionId }] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, active_run)
    values (${workspaceId}, ${user.id}, 'Director', 'director', ${{ id, status: "queued", trigger: "user" }}) returning id`;
  await sql`
    insert into runs (id, session_id, status, assignment, lease_expires_at)
    values (${id}, ${sessionId}, 'queued',
      ${{ runId: id, sessionId, role: "director", agent: { id: randomUUID(), name: "Director" } }}, ${new Date()})`;
  return id;
}

async function queueCheck(owner, { account = false } = {}) {
  const id = `discovery-${randomUUID()}`;
  await sql`
    insert into model_discoveries (id, workspace_id, user_id, status, trigger, lease_expires_at)
    values (${id}, ${account ? null : owner.workspaceId}, ${owner.id}, 'queued', 'manual', ${new Date(Date.now() + 3_600_000)})`;
  return id;
}

const added = [];

function processOf(id, token) {
  const instanceId = randomUUID();
  const post = (path, body, signal) =>
    call(`/worker${path}`, {
      method: "POST",
      body: { instanceId, ...body },
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
  const claim = async (slots = 20) => {
    const started = Date.now();
    const { status, data } = await post("/claim", { slots, provider: "test", isolation: "container" });
    assert.equal(status, 200);
    return { runs: data.runs, ids: data.runs.map((run) => run.runId).sort(), ms: Date.now() - started };
  };
  return {
    id,
    token,
    restart: () => processOf(id, token),
    claim,
    /** Claim, and give up when nothing came: whether it can take anything now. */
    idle: async () => {
      const signal = AbortSignal.timeout(400);
      return post("/claim", { slots: 20, provider: "test", isolation: "container" }, signal).then(
        ({ data }) => assert.fail(`It got ${JSON.stringify(data)}`),
        (error) => assert.equal(error.name, "TimeoutError", error)
      );
    },
    beat: (sandboxes = [], slots = 4) =>
      post("/heartbeat", { slots, provider: "test", isolation: "container", sandboxes }),
    exited: (runId, attempt = 1) => post(`/sandboxes/${runId}/exited`, { attempt, stage: "run", reason: "forged" }),
    issue: (runId, attempt = 1) =>
      post(`/sandboxes/${runId}/issues`, { attempt, kind: "note", message: "forged" }),
  };
}

async function worker(organizationId = null) {
  const id = `w-${randomUUID()}`;
  added.push(id);
  const { worker: info, token } = await api("/workers", {
    method: "POST",
    body: { name: id, organizationId },
    headers: root.headers,
    status: 201,
  });
  assert.equal(info.organization?.id ?? null, organizationId);
  return processOf(id, token);
}

const give = (id, organizationId, { as = root, status = 200 } = {}) =>
  api(`/workers/${id}/organization`, { method: "POST", body: { organizationId }, headers: as.headers, status });

const runner = (run, path = "", options = {}) =>
  call(`/runner/runs/${run.runId}${path}`, { ...options, headers: { Authorization: `Bearer ${run.token}` } });

async function notice(runId, pattern) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [session] = await sql`
      select s.active_run from sessions s join runs r on r.session_id = s.id where r.id = ${runId}`;
    if (pattern.test(session.active_run?.waiting ?? "")) return;
    if (Date.now() > deadline) assert.fail(`The notice is: ${session.active_run?.waiting}`);
    await sleep(50);
  }
}

// Whatever a test left must not reach the next one.
afterEach(async () => {
  for (const id of added.splice(0)) await call(`/workers/${id}`, { method: "DELETE", headers: root.headers });
  await sql`delete from workers`;
  await sql`update runs set status = 'cancelled' where status in ('queued', 'running')`;
  await sql`delete from model_discoveries`;
});

test("a worker of an organization claims only its workspaces' runs; a public one takes all", async () => {
  const [anns, open] = [await worker(ann.organizationId), await worker()];
  const [forAnn, forBen] = [await queueRun(ann), await queueRun(ben)];
  assert.deepEqual((await anns.claim()).ids, [forAnn]);
  await anns.idle();
  assert.deepEqual((await open.claim()).ids, [forBen]);

  const more = [await queueRun(ann), await queueRun(ben)].sort();
  assert.deepEqual((await open.claim()).ids, more, "public: everybody's");

  // The built-in worker is always public.
  const last = [await queueRun(ann), await queueRun(ben)].sort();
  assert.deepEqual((await processOf("local", builtInToken).claim()).ids, last);
});

test("many claims at once: no worker ever gets another organization's run", async () => {
  const workers = [await worker(ann.organizationId), await worker(ben.organizationId)];
  const owners = [ann, ben];
  const queued = [new Set(), new Set()];
  const got = [[], []];
  let done = false;
  const loops = workers.flatMap((process, i) =>
    [1, 2, 3].map(async (slots) => {
      while (!done) got[i].push(...(await process.claim(slots)).ids);
    })
  );
  await Promise.all(Array.from({ length: 24 }, async (_, i) => queued[i % 2].add(await queueRun(owners[i % 2]))));
  const deadline = Date.now() + 15_000;
  while (got[0].length + got[1].length < 24 && Date.now() < deadline) await sleep(20);
  done = true;
  await Promise.all(loops);
  for (const i of [0, 1]) {
    assert.equal(got[i].length, 12);
    assert.deepEqual(new Set(got[i]), queued[i]);
  }
});

test("model checks follow the same rule", async () => {
  const [anns, open] = [await worker(ann.organizationId), await worker()];
  const queue = async (owner) => [await queueCheck(owner), await queueCheck(owner, { account: true })].sort();
  const [forAnn, forBen] = [await queue(ann), await queue(ben)];
  assert.deepEqual((await anns.claim()).ids, forAnn);
  await anns.idle();
  assert.deepEqual((await open.claim()).ids, forBen);
});

test("a check nobody asked for is queued only when a worker could run it", async () => {
  const { requestDiscovery } = await import("../src/server/discoveries.ts");
  const bens = await worker(ben.organizationId);
  await bens.beat();
  const workspace = (owner) => ({ userId: owner.id, workspaceId: owner.workspaceId });
  assert.equal(await requestDiscovery(workspace(ann), "secrets"), null);
  assert.equal(await requestDiscovery({ userId: ann.id, workspaceId: null }, "secrets"), null);
  assert.equal(await requestDiscovery(workspace(ann), "auto"), null);
  assert.equal((await requestDiscovery(workspace(ben), "secrets")).status, "queued");
  await give(bens.id, null);
  assert.equal((await requestDiscovery(workspace(ann), "secrets")).status, "queued");
});

test("giving a waiting worker to an organization makes its claim look again", async () => {
  const moved = await worker(ben.organizationId);
  const run = await queueRun(ann);
  const waiting = moved.claim();
  await sleep(300);
  assert.deepEqual((await give(moved.id, ann.organizationId)).organization, {
    id: ann.organizationId,
    name: "Ann",
  });
  const { ids, ms } = await waiting;
  assert.deepEqual(ids, [run]);
  assert.ok(ms < 3_000, `woken, not timed out (${ms} ms)`);

  // What it holds goes on; a restart keeps its organization.
  await give(moved.id, ben.organizationId);
  const [held] = await sql`select status, worker_id from runs where id = ${run}`;
  assert.deepEqual([held.status, held.worker_id], ["queued", moved.id]);
  assert.deepEqual((await moved.beat([{ runId: run, attempt: 1, state: "running" }])).data.destroy, []);
  const restarted = moved.restart();
  await queueRun(ann);
  const forBen = await queueRun(ben);
  assert.deepEqual((await restarted.claim()).ids, [forBen]);
});

test("only server admins give workers to organizations", async () => {
  const member = await signUp("Not an admin");
  const { organizations: mine } = await api("/organizations", { headers: member.headers });
  const [organization] = mine;
  const { id } = await worker();
  await give(id, organization.id, { as: member, status: 403 });
  await give(id, "nonsense", { status: 400 });
  await give(id, undefined, { status: 400 });
  await give(id, randomUUID(), { status: 404 });
  await give("no-such-worker", null, { status: 404 });
  await give("local", organization.id, { status: 400 });
  for (const [organizationId, status] of [["nonsense", 400], [7, 400], [randomUUID(), 404]]) {
    const body = { name: `w-${randomUUID()}`, organizationId };
    await api("/workers", { method: "POST", body, headers: root.headers, status });
  }
  assert.equal((await give(id, organization.id)).organization.name, "Not an admin");

  const listed = await api("/workers", { headers: root.headers });
  assert.equal(listed.workers.find((item) => item.id === id).organization.id, organization.id);
  assert.ok(listed.organizations.some((item) => item.id === organization.id));
  // Its members see it, before it ever connected too.
  const seen = () => api(`/organizations/${organization.id}`, { headers: member.headers });
  assert.deepEqual((await seen()).workers, [{ id, provider: null, online: false }]);
  assert.equal((await seen()).organization.workers, 1);

  // The account can't be deleted with it: the worker would turn public.
  await api(`/users/${member.id}`, { headers: root.headers, method: "DELETE", status: 409 });
  await give(id, null);
  await api(`/users/${member.id}`, { headers: root.headers, method: "DELETE" });
  assert.equal((await sql`select 1 from organizations where id = ${organization.id}`).length, 0);

  process.env.APEX_MODE = "local";
  try {
    assert.equal((await call(`/workers/${id}/organization`, { method: "POST", body: { organizationId: null } })).status, 404);
  } finally {
    delete process.env.APEX_MODE;
  }
});

test("an organization with a worker can't be deleted, however the requests arrive", async () => {
  const headers = ann.headers;
  const target = await createOrganization(ann, "Gone");
  const { id } = await worker(target.id);
  await api(`/organizations/${target.id}`, { method: "DELETE", headers, status: 409 });
  // Removing the worker is enough.
  await api(`/workers/${id}`, { method: "DELETE", headers: root.headers });
  await api(`/organizations/${target.id}`, { method: "DELETE", headers, status: 204 });

  for (let i = 0; i < 10; i++) {
    const { id: organizationId } = await createOrganization(ann, `Race ${i}`);
    const { id: workerId } = await worker();
    const [deleted, given] = await Promise.all([
      call(`/organizations/${organizationId}`, { method: "DELETE", headers }),
      call(`/workers/${workerId}/organization`, { method: "POST", body: { organizationId }, headers: root.headers }),
    ]);
    const [row] = await sql`select organization_id from external_workers where id = ${workerId}`;
    if (deleted.status === 409) {
      assert.equal(given.status, 200);
      assert.equal(row.organization_id, organizationId);
    } else {
      assert.ok(deleted.response.ok);
      assert.equal(given.status, 404);
      assert.equal(row.organization_id, null);
    }
  }
});

test("a worker reaches nothing of another organization through the worker and runner routes", async () => {
  const [anns, bens] = [await worker(ann.organizationId), await worker(ben.organizationId)];
  await bens.beat();
  const waiting = await queueRun(ann);
  const check = await queueCheck(ann);
  // Queued and never claimed: it knows the id and nothing more.
  const untouched = async (id, table) => (await sql`select * from ${table} where id = ${id}`)[0];
  const [runs, checks] = [sql`runs`, sql`model_discoveries`];
  const before = [await untouched(waiting, runs), await untouched(check, checks)];
  const forge = async (attempts) => {
    for (const attempt of attempts) {
      for (const id of [waiting, check]) {
        const beat = await bens.beat([{ runId: id, attempt, state: "running", sandboxId: "stolen" }]);
        assert.deepEqual(beat.data.destroy, [{ runId: id, attempt }]);
        assert.equal((await bens.exited(id, attempt)).status, 204);
        assert.equal((await bens.issue(id, attempt)).status, 204);
      }
    }
    assert.equal((await sql`select 1 from run_issues where run_id in (${waiting}, ${check})`).length, 0);
  };
  await forge([1]);
  // Only the sweeper, which looks at queued runs again and again, moves its lease.
  const still = { ...(await untouched(waiting, runs)), lease_expires_at: before[0].lease_expires_at };
  assert.deepEqual(still, before[0]);
  assert.deepEqual(await untouched(check, checks), before[1]);

  const claimed = (await anns.claim()).runs;
  assert.deepEqual(claimed.map((run) => run.runId).sort(), [waiting, check].sort());
  await forge([1, 2]);
  assert.equal((await untouched(waiting, runs)).worker_id, anns.id);
  assert.equal((await untouched(check, checks)).worker_id, anns.id);

  // Neither its own token nor the token of a run it holds opens another run.
  await queueRun(ben);
  const [own] = (await bens.claim()).runs;
  assert.equal((await runner(own)).status, 200);
  for (const id of [waiting, check]) {
    for (const token of [bens.token, own.token]) {
      for (const [path, method, body] of [
        ["", "GET"],
        ["/commands", "GET"],
        ["/events", "POST", { events: [{ type: "heartbeat", seq: 1 }] }],
        ["/tools/list_tasks", "POST", { toolCallId: "t1", input: {} }],
        ["/git/access", "POST", { repository: "app", access: "read" }],
        ["/issues", "POST", { kind: "note", message: "x" }],
        ["/model-secrets/ANTHROPIC_API_KEY", "POST", { value: "x" }],
        ["/runtimes", "POST", { runtimes: [] }],
        [`/files/${randomUUID()}`, "GET"],
      ]) {
        const { status } = await runner({ runId: id, token }, path, { method, body });
        assert.equal(status, 404, `${method} ${path}`);
      }
      assert.equal((await runner({ runId: id, token })).status, 404);
      assert.equal((await runner({ runId: id, token }, "/commands")).status, 404);
    }
  }
  assert.equal((await untouched(waiting, runs)).attached, false, "no request reached the run");

  // Its token is no account: the rest of the API stays closed.
  const headers = { Authorization: `Bearer ${bens.token}` };
  for (const path of ["/organizations", "/workers", "/workspaces", `${ben.base}/tasks`, "/sessions"]) {
    assert.equal((await call(path, { headers })).status, 401, path);
  }
});

test("a director's run goes to an organization's worker only when that is all its user works in", async () => {
  const user = await person("Dora");
  const [doras, bens] = [await worker(user.organizationId), await worker(ben.organizationId)];
  await doras.beat();
  await bens.beat();
  // Anchored to a workspace of Ben's, or to none: it is Dora's director either way.
  for (const workspaceId of [ben.workspaceId, null]) {
    const run = await queueDirectorRun(user, workspaceId);
    await bens.idle();
    assert.deepEqual((await doras.claim()).ids, [run]);
  }

  // With a workspace elsewhere, the run would hand Dora's worker that one's data too.
  await api(`/organizations/${ben.organizationId}/members`, {
    method: "POST",
    body: { userId: user.id, role: "admin" },
    headers: ben.headers,
    status: 201,
  });
  const run = await queueDirectorRun(user);
  await doras.idle();
  await bens.idle();
  await notice(run, /^Your director works across more than one organization, so only a public worker can run it/);
  assert.deepEqual((await (await worker()).claim()).ids, [run]);
  // Her workspace's runs are still her worker's.
  const own = await queueRun(user);
  await bens.idle();
  assert.deepEqual((await doras.claim()).ids, [own]);
});

test("moving a workspace takes its queue to the new organization's workers", async () => {
  const target = await createOrganization(ann, "Target");
  const moving = { ...ann, ...(await createWorkspace(ann)) };
  const [anns, targets] = [await worker(ann.organizationId), await worker(target.id)];
  const run = await queueRun(moving);
  const waiting = targets.claim();
  await sleep(300);
  await api(moving.base, { method: "PATCH", body: { organizationId: target.id }, headers: ann.headers });
  const { ids, ms } = await waiting;
  assert.deepEqual(ids, [run]);
  assert.ok(ms < 3_000, `woken, not timed out (${ms} ms)`);
  await queueRun(moving);
  await anns.idle();
});

test("why a run waits counts only the workers and runs of its organization", async () => {
  const [anns, bens] = [await worker(ann.organizationId), await worker(ben.organizationId)];
  await bens.beat([], 3);
  await queueRun(ben);
  const run = await queueRun(ann);
  await notice(run, /^The workers online belong to other organizations\. This run is queued and starts as soon as one of yours, or a public one, connects\.$/);

  await anns.beat([], 2);
  await notice(run, /^Waiting for a worker to pick it up\.$/);
  await sql`update workers set active = slots where id = ${anns.id}`;
  await notice(run, /^All 2 worker slots are in use\. This run is queued/);
  // A public worker takes Ben's run first.
  await (await worker()).beat([], 1);
  await notice(run, /^Waiting for a free worker slot: 1 run is ahead of it\.$/);

  // The home page counts the workers that are there for its user.
  const online = async (user) => (await api("/overview", { headers: user.headers })).overview.totals.onlineWorkers;
  assert.deepEqual([await online(ann), await online(ben)], [2, 2]);
  await give(bens.id, ann.organizationId);
  assert.deepEqual([await online(ann), await online(ben)], [3, 1]);
});
