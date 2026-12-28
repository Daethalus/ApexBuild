import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Pinning keeps a session at the top of the sidebar, above the date groups:
// `PATCH /api/sessions/:id` with `pinned` pins and unpins it. The list says
// when each was pinned and stays in the order of the last change; the web app
// puts the pinned ones first. Pinning doesn't touch runs, survives archiving
// and restoring, and only chats and director sessions can be pinned.
//
// Runs against the test server (see tests/workspaces.test.mjs):
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl } = await startTestServer();

test("sessions are pinned and unpinned", { timeout: 120_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;
  let userId;

  async function api(path, { workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, response };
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

  async function createWorkspace(name) {
    const { data } = await api("/workspaces", { method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace.slug;
  }

  async function createSession(workspace, title) {
    const { data } = await api("/sessions", {
      method: "POST",
      body: { workspace, title: title ?? `Pin test ${randomUUID()}` },
      status: 201,
    });
    return data.session;
  }

  async function listSessions(workspace) {
    return (await api(`/sessions?workspace=${workspace}`)).data.sessions;
  }

  async function getSession(id) {
    return (await api(`/sessions/${id}`)).data.session;
  }

  /** Give a session a fixed place in the date groups; creates never tie. */
  async function setUpdatedAt(id, minutesAgo) {
    await sql`update sessions set updated_at = now() - ${`${minutesAgo} minutes`} where id = ${id}`;
  }

  ({ cookie: authCookie, userId } = await signUpForTests());

  try {
    const workspace = await createWorkspace(`Pin test ${randomUUID()}`);

    await t.test("the list says which sessions are pinned, and when", async () => {
      const first = await createSession(workspace, "First session");
      const second = await createSession(workspace, "Second session");
      const third = await createSession(workspace, "Third session");
      await setUpdatedAt(first.id, 180);
      await setUpdatedAt(second.id, 120);
      await setUpdatedAt(third.id, 60);
      assert.equal(first.pinnedAt ?? null, null);

      assert.deepEqual(
        (await listSessions(workspace)).map((s) => s.id),
        [third.id, second.id, first.id],
        "unpinned sessions are newest first"
      );

      const newestFirst = [third.id, second.id, first.id];
      const pins = async () => {
        const sessions = await listSessions(workspace);
        assert.deepEqual(sessions.map((s) => s.id), newestFirst, "pinning changes no order");
        return Object.fromEntries(sessions.map((s) => [s.id, s.pinnedAt]));
      };

      await api(`/sessions/${first.id}`, { method: "PATCH", body: { pinned: true }, status: 204 });
      const pinned = (await pins())[first.id];
      assert.ok(pinned, "the summary carries when the session was pinned");
      assert.equal((await getSession(first.id)).pinnedAt, pinned);

      // Pinning is a no-op the second time: it keeps the first time.
      await api(`/sessions/${first.id}`, { method: "PATCH", body: { pinned: true }, status: 204 });
      assert.equal((await pins())[first.id], pinned);

      // A newer pin is later than an older one, which puts it above.
      await api(`/sessions/${second.id}`, { method: "PATCH", body: { pinned: true }, status: 204 });
      const both = await pins();
      assert.ok(both[second.id] > both[first.id]);
      assert.equal(both[third.id], null);

      await api(`/sessions/${first.id}`, { method: "PATCH", body: { pinned: false }, status: 204 });
      await api(`/sessions/${first.id}`, { method: "PATCH", body: { pinned: false }, status: 204 });
      assert.deepEqual(await pins(), { [first.id]: null, [second.id]: both[second.id], [third.id]: null });
    });

    await t.test("archiving keeps the pin for when the session is restored", async () => {
      const session = await createSession(workspace, "Archived while pinned");
      await api(`/sessions/${session.id}`, { method: "PATCH", body: { pinned: true }, status: 204 });
      const pinnedAt = (await getSession(session.id)).pinnedAt;
      assert.ok(pinnedAt);

      await api(`/sessions/${session.id}`, { method: "PATCH", body: { archived: true }, status: 204 });
      assert.equal((await getSession(session.id)).pinnedAt, pinnedAt);
      assert.equal((await listSessions(workspace)).some((s) => s.id === session.id), false);

      await api(`/sessions/${session.id}`, { method: "PATCH", body: { archived: false }, status: 204 });
      const restored = (await listSessions(workspace)).filter((s) => s.id === session.id);
      assert.equal(restored.length, 1);
      assert.equal(restored[0].pinnedAt, pinnedAt);
    });

    await t.test("only chats can be pinned", async () => {
      // Subagent and workflow transcripts aren't on the sidebar.
      const [row] = await sql`
        insert into sessions (workspace_id, user_id, title, kind)
        select id, ${userId}, 'Subagent transcript', 'subagent'
        from workspaces where slug = ${workspace}
        returning id
      `;
      await api(`/sessions/${row.id}`, { method: "PATCH", body: { pinned: true }, status: 409 });
      await api(`/sessions/${row.id}`, { method: "PATCH", body: { pinned: false }, status: 409 });
    });

    await t.test("unknown sessions are 404s", async () => {
      const missing = randomUUID();
      await api(`/sessions/${missing}`, { method: "PATCH", body: { pinned: true }, status: 404 });
      await api(`/sessions/${missing}`, { method: "PATCH", body: { pinned: false }, status: 404 });
      await api("/sessions/not-a-uuid", { method: "PATCH", body: { pinned: true }, status: 404 });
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
    if (userId) await sql`delete from users where id = ${userId}`;
  }
});
