import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Run against a local app with its migrations applied. Every workspace-scoped
// URL names its workspace — the browser uses the slug, the id resolves too —
// and no "current" workspace is stored anywhere (no cookie, no active id).
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl } = await startTestServer();

test("workspace persistence, slugs and isolation", { timeout: 120_000 }, async (t) => {
  const workspaceIds = [];
  const cookies = new Map();
  let authCookie;
  let userId;
  let memberCookie;
  let memberUserId;
  let outsiderCookie;
  let outsiderUserId;

  async function api(path, { as, workspace, method = "GET", body, status = 200 } = {}) {
    const url = workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`;
    const response = await fetch(new URL(url, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(cookies.get(as) ? { Cookie: cookies.get(as) } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${url}: ${JSON.stringify(data)}`);
    return { data, response };
  }

  async function signUpForTests(name = "Integration test") {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name,
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
    const cookie = setCookie.split(";")[0];
    const { user } = JSON.parse(text);
    return { cookie, userId: user.id };
  }

  /** Creates a workspace as the main user; returns the workspace (slug and id). */
  async function createWorkspace(name) {
    const { data } = await api("/workspaces", { as: "main", method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  ({ cookie: authCookie, userId } = await signUpForTests());
  cookies.set("main", authCookie);

  try {
    const workspaceA = await createWorkspace(`Workspace test A ${randomUUID()}`);
    const workspaceB = await createWorkspace(`Workspace test B ${randomUUID()}`);
    const a = workspaceA.slug;
    const b = workspaceB.slug;
    const aId = workspaceA.id;
    let task;
    let session;
    let managerA;
    let managerB;

    await t.test("creates workspaces with a slug taken from the name", async () => {
      // A name unique to this run, so the checks don't trip over leftovers.
      const tag = randomUUID().slice(0, 8);
      const name = `My Team! ${tag}`;
      const named = await createWorkspace(name);
      assert.equal(named.slug, `my-team-${tag}`);
      assert.equal(named.role, "admin");
      const numbered = await createWorkspace(name);
      assert.equal(numbered.slug, `my-team-${tag}-2`);
      // The same name, spaced and cased differently, is the same slug again.
      const again = await createWorkspace(`  my   TEAM!  ${tag}  `);
      assert.equal(again.slug, `my-team-${tag}-3`);
      // Reserved root segments get a suffix so a workspace can't shadow a route.
      const reserved = await createWorkspace("api");
      assert.match(reserved.slug, /^api-workspace(-\d+)?$/);
      // `/settings` is the account and server settings area: no workspace takes it.
      const settings = await createWorkspace("Settings");
      assert.match(settings.slug, /^settings-workspace(-\d+)?$/);
      // A name with nothing slug-worthy still gets a slug.
      const empty = await createWorkspace("!!!");
      assert.match(empty.slug, /^workspace(-\d+)?$/);
      // The slug is in the database, not just the response.
      const [row] = await sql`select slug from workspaces where id = ${named.id}`;
      assert.equal(row.slug, `my-team-${tag}`);
      const slugs = await sql`select slug from workspaces where id in ${sql(workspaceIds)}`;
      assert.equal(new Set(slugs.map((r) => r.slug)).size, slugs.length, "slugs are unique");
      assert.ok(a.length > 0 && b.length > 0);
    });

    await t.test("validates workspace input and persists normalized settings", async () => {
      for (const body of [null, [], {}, { name: "   " }, { name: "x".repeat(81) }, { name: "Valid", description: 123 }, { name: "Valid", description: "x".repeat(1001) }]) {
        await api("/workspaces", { as: "main", method: "POST", body, status: 400 });
      }
      await api("", { as: "main", workspace: a, method: "PATCH", body: { name: "  Renamed   workspace  ", description: "  A project  " } });
      const { data } = await api("/workspaces", { as: "main" });
      const updated = data.workspaces.find((item) => item.id === aId);
      assert.equal(updated.name, "Renamed workspace");
      assert.equal(updated.description, "A project");
      assert.equal(updated.slug, a);
      // No stored "current" workspace: the list has no active id.
      assert.equal("activeWorkspaceId" in data, false);
      assert.ok(data.workspaces.every((item) => typeof item.slug === "string" && item.slug.length > 0));
      await api("", { as: "main", workspace: "not-a-workspace", method: "PATCH", body: { name: "Valid" }, status: 404 });
    });

    await t.test("resolves a workspace by slug and by id", async () => {
      for (const param of [a, aId]) {
        const { data } = await api("/tasks", { as: "main", workspace: param });
        assert.ok(Array.isArray(data.tasks), `GET /api/workspaces/${param}/tasks`);
        assert.equal((await api("", { as: "main", workspace: param, method: "PATCH", body: { description: "By either" } })).data.workspace.id, aId);
      }
      await api("/tasks", { as: "main", workspace: "no-such-workspace", status: 404 });
      await api("/tasks", { as: "main", workspace: randomUUID(), status: 404 });
    });

    await t.test("toggles automatic merge, off by default", async () => {
      const before = (await api("/workspaces", { as: "main" })).data.workspaces.find((item) => item.id === aId);
      assert.equal(before.autoMerge, false);
      for (const autoMerge of [1, "yes", null]) {
        await api("", { as: "main", workspace: a, method: "PATCH", body: { autoMerge }, status: 400 });
      }
      const on = await api("", { as: "main", workspace: a, method: "PATCH", body: { autoMerge: true } });
      assert.equal(on.data.workspace.autoMerge, true);
      const listed = (await api("/workspaces", { as: "main" })).data.workspaces.find((item) => item.id === aId);
      assert.equal(listed.autoMerge, true);
      const off = await api("", { as: "main", workspace: a, method: "PATCH", body: { autoMerge: false } });
      assert.equal(off.data.workspace.autoMerge, false);
    });

    await t.test("refuses a non-member with 403 and an unknown workspace with 404", async () => {
      ({ cookie: outsiderCookie, userId: outsiderUserId } = await signUpForTests("Outsider"));
      cookies.set("outsider", outsiderCookie);
      const denied = await api("/tasks", { as: "outsider", workspace: a, status: 403 });
      assert.equal(denied.data.error, "You don't have access to this workspace");
      const unknown = await api("/tasks", { as: "outsider", workspace: "no-such-workspace", status: 404 });
      assert.equal(unknown.data.error, "Workspace not found");
      // Settings are admin-only: a plain member of another workspace gets 403.
      const notAdmin = await api("", {
        as: "outsider",
        workspace: a,
        method: "PATCH",
        body: { description: "Not allowed" },
        status: 403,
      });
      assert.equal(notAdmin.data.error, "You don't have access to this workspace");
      // The outsider sees no workspace at all and no sessions anywhere.
      assert.deepEqual((await api("/workspaces", { as: "outsider" })).data.workspaces, []);
    });

    await t.test("a member of one workspace is refused on another's URLs", async () => {
      // A user who can open A but not B.
      ({ cookie: memberCookie, userId: memberUserId } = await signUpForTests("Member"));
      cookies.set("member", memberCookie);
      await sql`insert into workspace_members (workspace_id, user_id, role) values (${aId}, ${memberUserId}, 'member')`;
      assert.equal((await api("/tasks", { as: "member", workspace: a })).data.tasks.length, 0);
      const refused = await api("/tasks", { as: "member", workspace: b, status: 403 });
      assert.equal(refused.data.error, "You don't have access to this workspace");
      await api("/sessions", { as: "member", workspace: b, status: 403 });
      await api("", { as: "member", workspace: b, method: "PATCH", body: { name: "Nope" }, status: 403 });
      // The same user's membership list names only the workspace they joined.
      assert.deepEqual((await api("/workspaces", { as: "member" })).data.workspaces.map((item) => item.slug), [a]);
    });

    await t.test("isolates task lists, updates and deletion", async () => {
      ({ data: { task } } = await api("/tasks", { as: "main", workspace: a, method: "POST", body: { title: "A's task" }, status: 201 }));
      assert.deepEqual((await api("/tasks", { as: "main", workspace: b })).data.tasks, []);
      await api(`/tasks/${task.id}`, { as: "main", workspace: b, method: "PATCH", body: { status: "done" }, status: 404 });
      await api(`/tasks/${task.id}`, { as: "main", workspace: b, method: "DELETE", status: 404 });
      const { data } = await api(`/tasks/${task.id}`, { as: "main", workspace: a, method: "PATCH", body: { status: "in_progress" } });
      assert.equal(data.task.status, "in_progress");
      assert.deepEqual(data.activity.map((entry) => [entry.kind, entry.from, entry.to]), [["status", "backlog", "in_progress"]]);
      assert.equal((await api("/tasks", { as: "main", workspace: a })).data.tasks.length, 1);
    });

    await t.test("numbers tasks per workspace and isolates task details and comments", async () => {
      assert.equal(task.number, 1);
      const { data: { task: second } } = await api("/tasks", { as: "main", workspace: a, method: "POST", body: { title: "Second", priority: "high" }, status: 201 });
      assert.equal(second.number, 2);
      assert.equal(second.priority, "high");
      const { data: { task: other } } = await api("/tasks", { as: "main", workspace: b, method: "POST", body: { title: "B's first" }, status: 201 });
      assert.equal(other.number, 1);

      await api(`/tasks/${task.id}`, { as: "main", workspace: b, status: 404 });
      await api(`/tasks/${task.id}/comments`, { as: "main", workspace: b, method: "POST", body: { body: "hi" }, status: 404 });
      for (const body of [{}, { body: "   " }, { body: 1 }]) {
        await api(`/tasks/${task.id}/comments`, { as: "main", workspace: a, method: "POST", body, status: 400 });
      }
      const { data: { comment } } = await api(`/tasks/${task.id}/comments`, { as: "main", workspace: a, method: "POST", body: { body: "  Looks good  " }, status: 201 });
      assert.equal(comment.body, "Looks good");
      await api(`/tasks/${task.id}/comments/${comment.id}`, { as: "main", workspace: b, method: "DELETE", status: 404 });
      const { data: detail } = await api(`/tasks/${task.id}`, { as: "main", workspace: a });
      assert.deepEqual(detail.activity.map((entry) => entry.kind), ["created", "status", "comment"]);
      await api(`/tasks/${task.id}/comments/${comment.id}`, { as: "main", workspace: a, method: "DELETE", status: 204 });
      await api(`/tasks/${task.id}`, { as: "main", workspace: a, method: "PATCH", body: { priority: "nope" }, status: 400 });
    });

    await t.test("isolates session details, event streams, runs and deletion", async () => {
      ({ data: { session } } = await api("/sessions", { as: "main", workspace: a, method: "POST", body: { title: "A's session" }, status: 201 }));
      assert.deepEqual((await api("/sessions", { as: "main", workspace: b })).data.sessions, []);
      await api(`/sessions/${session.id}`, { as: "main", workspace: b, status: 404 });
      await api(`/sessions/${session.id}/events`, { as: "main", workspace: b, status: 404 });
      await api(`/sessions/${session.id}/runs`, { as: "main", workspace: b, method: "POST", body: { message: "hello" }, status: 404 });
      await api(`/sessions/${session.id}`, { as: "main", workspace: b, method: "DELETE", status: 404 });
      assert.equal((await api(`/sessions/${session.id}`, { as: "main", workspace: a })).data.session.title, "A's session");
    });

    await t.test("allows the same agent name and independent defaults in each workspace", async () => {
      const { data: { runtimes } } = await api("/runtimes", { as: "main" });
      const runtime = runtimes.find((item) => item.models.length > 0);
      assert.ok(runtime, "A runtime model is required for the agents test");
      const body = { name: "Manager", role: "manager", instructions: "Help with this project.", runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }] };
      ({ data: { agent: managerA } } = await api("/agents", { as: "main", workspace: a, method: "POST", body, status: 201 }));
      ({ data: { agent: managerB } } = await api("/agents", { as: "main", workspace: b, method: "POST", body, status: 201 }));
      assert.equal(managerA.isDefault, true);
      assert.equal(managerB.isDefault, true);
      await api("/agents", { as: "main", workspace: a, method: "POST", body, status: 409 });
      await api(`/agents/${managerA.id}`, { as: "main", workspace: b, status: 404 });
      await api(`/agents/${managerA.id}`, { as: "main", workspace: b, method: "PATCH", body: { name: "Changed" }, status: 404 });
      await api(`/agents/${managerA.id}`, { as: "main", workspace: b, method: "DELETE", status: 404 });
      assert.deepEqual((await api("/chat/options", { as: "main", workspace: b })).data.managers.map((item) => item.id), [managerB.id]);

      const { data: { agent: replacement } } = await api("/agents", { as: "main", workspace: a, method: "POST", body: { ...body, name: "Replacement", isDefault: true }, status: 201 });
      assert.equal((await api(`/agents/${managerA.id}`, { as: "main", workspace: a })).data.agent.isDefault, false);
      assert.equal((await api(`/agents/${managerB.id}`, { as: "main", workspace: b })).data.agent.isDefault, true);
      await api(`/agents/${replacement.id}`, { as: "main", workspace: a, method: "DELETE", status: 204 });
      assert.equal((await api(`/agents/${managerA.id}`, { as: "main", workspace: a })).data.agent.isDefault, true);
    });

    await t.test("only assigns tasks to members of the same workspace", async () => {
      // Tasks are assigned to people (docs/user-ownership.md §4): never to an
      // agent, nor to someone who can't open the workspace.
      await api(`/tasks/${task.id}`, { as: "main", workspace: a, method: "PATCH", body: { assigneeId: managerA.id }, status: 400 });
      await api(`/tasks/${task.id}`, { as: "main", workspace: a, method: "PATCH", body: { assigneeId: outsiderUserId }, status: 400 });
      const { data } = await api(`/tasks/${task.id}`, { as: "main", workspace: a, method: "PATCH", body: { assigneeId: memberUserId } });
      assert.equal(data.task.assigneeId, memberUserId);
      assert.deepEqual(data.activity[0].to, { id: memberUserId, name: "Member" });
      assert.equal((await api(`/tasks/${task.id}`, { as: "main", workspace: a, method: "PATCH", body: { assigneeId: null } })).data.task.assigneeId, null);
    });

    await t.test("rejects a manager from another workspace before starting a worker", async () => {
      const { data } = await api(`/sessions/${session.id}/runs`, {
        as: "main", workspace: a, method: "POST", body: { message: "hello", agentId: managerB.id }, status: 400,
      });
      assert.match(data.error, /isn't one of yours/i);
      assert.equal((await api(`/sessions/${session.id}`, { as: "main", workspace: a })).data.session.messages.length, 0);
    });

    await t.test("isolates cancellation of runs", async () => {
      const id = `run-${randomUUID()}`;
      await sql`insert into runs (id, session_id, status, token_hash, assignment, lease_expires_at)
        values (${id}, ${session.id}, 'completed', 'test', ${sql.json({})}, now())`;
      await api(`/runs/${id}/cancel`, { as: "main", workspace: b, method: "POST", status: 404 });
      assert.equal((await api(`/runs/${id}/cancel`, { as: "main", workspace: a, method: "POST", status: 202 })).data.run.status, "completed");
      // An outsider can't cancel through either workspace.
      await api(`/runs/${id}/cancel`, { as: "outsider", workspace: a, method: "POST", status: 403 });
    });
  } finally {
    if (workspaceIds.length) {
      await sql.begin(async (tx) => {
        await tx`delete from sessions where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from tasks where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from agents where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from workspaces where id in ${tx(workspaceIds)}`;
      });
    }
    for (const id of [userId, memberUserId, outsiderUserId]) {
      if (id) await sql`delete from users where id = ${id}`;
    }
  }
});
