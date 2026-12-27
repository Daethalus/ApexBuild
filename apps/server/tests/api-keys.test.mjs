import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Personal API keys: created in Settings → API keys, they authenticate the API
// with `Authorization: Bearer apex_...` and act as their user. They can't
// manage the account (password, keys), are stored only as hashes, and stop
// working when revoked or expired.
//
// Run against the test server (`npm run dev:test`, test database migrated with
// `npm run db:test`):
//   APEX_TEST_URL=http://localhost:3001 npm run test:api-keys -w app
const { baseUrl } = await startTestServer();

test("API keys act as their user and stay under its control", { timeout: 120_000 }, async (t) => {
  const userIds = [];
  const workspaceIds = [];
  const PASSWORD = "test-password-123";

  async function signUp(name) {
    const email = `api-key-${randomUUID()}@example.com`;
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD, name }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const cookie = (response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie")).split(";")[0];
    const { user } = JSON.parse(text);
    userIds.push(user.id);
    return { email, userId: user.id, cookie };
  }

  async function api(path, { cookie, key, workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(
      new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl),
      {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }
    );
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  }

  async function createWorkspace(cookie, name) {
    const data = await api("/workspaces", { cookie, method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace.slug;
  }

  async function createKey(cookie, input = { name: "Test key" }) {
    const data = await api("/api-keys", { cookie, method: "POST", body: input, status: 201 });
    return data;
  }

  try {
    const alice = await signUp("Alice");
    const bob = await signUp("Bob");
    const aliceWorkspace = await createWorkspace(alice.cookie, "Alice's workspace");
    const bobWorkspace = await createWorkspace(bob.cookie, "Bob's workspace");

    await t.test("creating a key returns it once and stores only its hash", async () => {
      const created = await createKey(alice.cookie, { name: "Claude Desktop" });
      assert.match(created.token, /^apex_[A-Za-z0-9_-]{40,}$/);
      assert.equal(created.key.name, "Claude Desktop");
      assert.ok(created.token.startsWith(created.key.prefix));
      assert.equal(created.key.lastUsedAt, null);
      assert.equal(created.key.expiresAt, null);

      const [row] = await sql`
        select token_hash, prefix, name from api_keys where id = ${created.key.id}`;
      assert.ok(row, "the key row exists");
      assert.match(row.token_hash, /^[0-9a-f]{64}$/);
      assert.notEqual(row.token_hash, created.token);
      assert.doesNotMatch(JSON.stringify(row), new RegExp(created.token.slice(8)));
      assert.equal(row.prefix, created.key.prefix);
    });

    await t.test("a key authenticates the API as its user, in its workspaces only", async () => {
      const { token } = await createKey(alice.cookie);

      const me = await api("/auth/me", { key: token });
      assert.equal(me.user.email, alice.email);

      const workspaces = await api("/workspaces", { key: token });
      assert.deepEqual(workspaces.workspaces.map((workspace) => workspace.slug), [aliceWorkspace]);

      const tasks = await api("/tasks", { key: token, workspace: aliceWorkspace });
      assert.ok(Array.isArray(tasks.tasks));

      const createdTask = await api("/tasks", {
        key: token,
        workspace: aliceWorkspace,
        method: "POST",
        body: { title: "Made with an API key" },
        status: 201,
      });
      assert.equal(createdTask.task.title, "Made with an API key");

      // Bob's workspace is not the key's to read.
      await api("/tasks", { key: token, workspace: bobWorkspace, status: 403 });
      // ...nor can Bob use Alice's key's workspace through his own key.
      const bobKey = await createKey(bob.cookie);
      await api("/tasks", { key: bobKey.token, workspace: aliceWorkspace, status: 403 });
    });

    await t.test("the key's last use is recorded", async () => {
      const { token, key } = await createKey(alice.cookie);
      const before = await sql`select last_used_at from api_keys where id = ${key.id}`;
      assert.equal(before[0].last_used_at, null);
      await api("/workspaces", { key: token });
      const [after] = await sql`select last_used_at from api_keys where id = ${key.id}`;
      assert.ok(after.last_used_at instanceof Date);
      const listed = await api("/api-keys", { cookie: alice.cookie });
      const listedKey = listed.keys.find((item) => item.id === key.id);
      assert.ok(listedKey.lastUsedAt);
    });

    await t.test("a key can't manage the account or other keys", async () => {
      const { token } = await createKey(alice.cookie);
      await api("/api-keys", { key: token, status: 401 });
      await api("/api-keys", {
        key: token,
        method: "POST",
        body: { name: "Escalated key" },
        status: 401,
      });
      await api("/auth/password", {
        key: token,
        method: "POST",
        body: { currentPassword: PASSWORD, newPassword: "test-password-456" },
        status: 401,
      });
    });

    await t.test("revoking a key stops it immediately", async () => {
      const { token, key } = await createKey(alice.cookie);
      await api(`/api-keys/${key.id}`, { key: token, method: "DELETE", status: 401 });
      await api(`/api-keys/${key.id}`, { cookie: alice.cookie, method: "DELETE", status: 204 });
      await api("/workspaces", { key: token, status: 401 });
      const rows = await sql`select id from api_keys where id = ${key.id}`;
      assert.equal(rows.length, 0);
    });

    await t.test("an expired key stops working and is cleaned up", async () => {
      const { token, key } = await createKey(alice.cookie);
      await sql`update api_keys set expires_at = now() - 60000 where id = ${key.id}`;
      await api("/workspaces", { key: token, status: 401 });
      const rows = await sql`select id from api_keys where id = ${key.id}`;
      assert.equal(rows.length, 0);
    });

    await t.test("unknown and malformed keys are rejected", async () => {
      await api("/workspaces", { key: "apex_not_a_real_key_000000000000", status: 401 });
      await api("/workspaces", { key: "not-even-close", status: 401 });
    });

    await t.test("keys belong to their account: another user can't revoke one", async () => {
      const { key } = await createKey(alice.cookie);
      await api(`/api-keys/${key.id}`, { cookie: bob.cookie, method: "DELETE", status: 404 });
      const listed = await api("/api-keys", { cookie: alice.cookie });
      assert.ok(listed.keys.some((item) => item.id === key.id));
    });

    await t.test("key input is validated", async () => {
      await api("/api-keys", {
        cookie: alice.cookie,
        method: "POST",
        body: { expiresInDays: 0 },
        status: 400,
      });
      await api("/api-keys", {
        cookie: alice.cookie,
        method: "POST",
        body: { name: "x".repeat(81) },
        status: 400,
      });
    });
  } finally {
    for (const id of workspaceIds) {
      await sql`delete from runs where session_id in (select id from sessions where workspace_id = ${id})`;
      await sql`delete from sessions where workspace_id = ${id}`;
      await sql`delete from tasks where workspace_id = ${id}`;
      await sql`delete from agents where workspace_id = ${id}`;
      await sql`delete from workspaces where id = ${id}`;
    }
    for (const id of userIds) {
      await sql`delete from users where id = ${id}`;
    }
  }
});
