// Model secrets: each user's own (docs/user-ownership.md §2), the settings API
// and the runner assignment, which carries the session user's secrets. Runs against a
// local app (`APEX_TEST_URL`) with its migrations applied. Each test workspace
// is removed in finally; existing workspaces are never edited.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";


const { baseUrl } = await startTestServer();

test("model secrets settings and runner assignment", { timeout: 120_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;
  let userId;
  const oauthToken = `sk-ant-oat01-${randomUUID()}`;
  const opencodeKey = `sk-${randomUUID()}`;

  async function api(path, { workspace, method = "GET", body, headers = {}, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = response.status === 204 ? "" : await response.text();
    const data = text ? JSON.parse(text) : undefined;
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return { data, text };
  }

  async function signUp() {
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
    return { cookie: setCookie.split(";")[0], userId: JSON.parse(text).user.id };
  }

  async function createWorkspace(name) {
    const { data } = await api("/workspaces", { method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  ({ cookie: authCookie, userId } = await signUp());

  try {
    const { slug: a, id: aId } = await createWorkspace(`Model secrets A ${randomUUID()}`);

    await t.test("secrets are each member's own and never returned", async () => {
      const empty = await api("/account/model-secrets");
      assert.deepEqual(empty.data.secrets, []);
      assert.equal(typeof empty.data.developmentKey, "boolean");

      const { data, text } = await api("/account/model-secrets/CLAUDE_CODE_OAUTH_TOKEN", {
        method: "PUT",
        body: { value: `  ${oauthToken}\n` },
      });
      assert.equal(data.secret.name, "CLAUDE_CODE_OAUTH_TOKEN");
      assert.equal(data.secret.hint, oauthToken.slice(-4));
      assert.equal(data.secret.readable, true);
      assert.ok(!text.includes(oauthToken));

      await api("/account/model-secrets/OPENCODE_API_KEY", {
        method: "PUT",
        body: { value: "sk-old" },
      });
      const replaced = await api("/account/model-secrets/OPENCODE_API_KEY", {
        method: "PUT",
        body: { value: opencodeKey },
      });
      assert.equal(replaced.data.secret.hint, opencodeKey.slice(-4));

      const list = await api("/account/model-secrets");
      assert.deepEqual(
        list.data.secrets.map((secret) => secret.name),
        ["CLAUDE_CODE_OAUTH_TOKEN", "OPENCODE_API_KEY"]
      );
      assert.ok(!list.text.includes(oauthToken) && !list.text.includes(opencodeKey));

      // Stored encrypted, not in plain text, as the user's.
      const rows = await sql`select value_ciphertext from account_model_secrets where user_id = ${userId}`;
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.ok(row.value_ciphertext.startsWith("v1:"));
        assert.ok(!row.value_ciphertext.includes(oauthToken) && !row.value_ciphertext.includes(opencodeKey));
      }
      const [{ n }] = await sql`select count(*) as n from model_secrets where workspace_id = ${aId}`;
      assert.equal(n, 0, "nothing is stored as the workspace's");

      // Another member of the same workspace doesn't see them.
      const other = await signUp();
      await sql`
        insert into workspace_members (workspace_id, user_id, role)
        values (${aId}, ${other.userId}, 'member')`;
      const theirs = await api("/account/model-secrets", { headers: { Cookie: other.cookie } });
      assert.deepEqual(theirs.data.secrets, []);
      await sql`delete from users where id = ${other.userId}`;
    });

    await t.test("the workspace model secrets API is gone", async () => {
      // Secrets are personal now (docs/user-ownership.md §2).
      for (const [method, path] of [
        ["GET", `/api/workspaces/${a}/model-secrets`],
        ["PUT", `/api/workspaces/${a}/model-secrets/ANTHROPIC_API_KEY`],
      ]) {
        const response = await fetch(new URL(path, baseUrl), {
          method,
          headers: { "Content-Type": "application/json", Cookie: authCookie },
          ...(method === "PUT" ? { body: JSON.stringify({ value: "sk-ant-api03-x" }) } : {}),
        });
        await response.body?.cancel();
        assert.ok([404, 405].includes(response.status), `${method} ${path}: ${response.status}`);
      }
    });

    await t.test("unknown names and bad values are refused", async () => {
      await api("/account/model-secrets/NODE_OPTIONS", {
        method: "PUT",
        body: { value: "--require ./evil.js" },
        status: 404,
      });
      for (const body of [{}, { value: "" }, { value: "   " }, { value: "two words" }, { value: 42 }, []]) {
        await api("/account/model-secrets/ANTHROPIC_API_KEY", {
          method: "PUT",
          body,
          status: 400,
        });
      }
      await api("/account/model-secrets/ANTHROPIC_API_KEY", {
        method: "PUT",
        body: { value: "x".repeat(10_001) },
        status: 400,
      });
    });

    /** A running run of `sessionId`, as a runner sees it, and its token. */
    async function runOf(sessionId) {
      const runId = `run-${randomUUID()}`;
      const runToken = `token-${randomUUID()}`;
      const assignment = {
        runId,
        sessionId,
        prompt: "",
        history: [],
        agent: { id: randomUUID(), name: "Manager", instructions: "", runtimes: [] },
        role: "manager",
        environment: "",
        tools: [],
      };
      await sql`
        insert into runs (id, session_id, status, token_hash, assignment, lease_expires_at, trigger)
        values (
          ${runId}, ${sessionId}, 'running',
          ${createHash("sha256").update(runToken).digest("hex")},
          ${sql.json(assignment)},
          now() + 300000,
          'user'
        )
      `;
      return { runId, runToken };
    }

    await t.test("a runner gets its session user's secrets, never stored with the run", async () => {
      const { data: sessionRes } = await api("/sessions", {
        workspace: a,
        method: "POST",
        body: { title: "Model secrets runner test" },
        status: 201,
      });
      const { runId, runToken } = await runOf(sessionRes.session.id);
      const { data } = await api(`/runner/runs/${runId}`, {
        headers: { Authorization: `Bearer ${runToken}`, Cookie: "" },
      });
      assert.deepEqual(data.assignment.modelSecrets, {
        CLAUDE_CODE_OAUTH_TOKEN: oauthToken,
        OPENCODE_API_KEY: opencodeKey,
      });
      const [stored] = await sql`select assignment as assignment from runs where id = ${runId}`;
      assert.ok(!stored.assignment.includes(oauthToken));
      // The wrong token gets nothing.
      await api(`/runner/runs/${runId}`, {
        headers: { Authorization: "Bearer wrong", Cookie: "" },
        status: 404,
      });

      // Another member's session in the same workspace runs with their
      // secrets, not with this user's.
      const other = await signUp();
      await sql`
        insert into workspace_members (workspace_id, user_id, role)
        values (${aId}, ${other.userId}, 'member')`;
      const theirKey = `sk-ant-api03-${randomUUID()}`;
      await api("/account/model-secrets/ANTHROPIC_API_KEY", {
        method: "PUT",
        body: { value: theirKey },
        headers: { Cookie: other.cookie },
      });
      const { data: theirSession } = await api("/sessions", {
        workspace: a,
        method: "POST",
        body: { title: "Another member's session" },
        headers: { Cookie: other.cookie },
        status: 201,
      });
      const theirs = await runOf(theirSession.session.id);
      const { data: theirData } = await api(`/runner/runs/${theirs.runId}`, {
        headers: { Authorization: `Bearer ${theirs.runToken}`, Cookie: "" },
      });
      assert.deepEqual(theirData.assignment.modelSecrets, { ANTHROPIC_API_KEY: theirKey });
      await sql`delete from runs where session_id = ${theirSession.session.id}`;
      await sql`delete from sessions where id = ${theirSession.session.id}`;
      await sql`delete from users where id = ${other.userId}`;
    });

    await t.test("a rotated ChatGPT sign-in is written back to its session user's secret", async () => {
      const signedIn = JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          id_token: "id-token",
          access_token: "access-token",
          refresh_token: "refresh-token",
          account_id: "account",
        },
        last_refresh: "2026-12-01T00:00:00Z",
      });
      const refreshed = JSON.stringify({
        ...JSON.parse(signedIn),
        tokens: { ...JSON.parse(signedIn).tokens, access_token: "new-access-token", refresh_token: "new-refresh-token" },
      });

      const stored = await api("/account/model-secrets/CODEX_AUTH_JSON", {
        method: "PUT",
        body: { value: signedIn },
      });
      assert.equal(stored.data.secret.hint, "file");

      // The whole file, not a key; anything else is refused at once.
      for (const value of ["not json", JSON.stringify({ auth_mode: "chatgpt" }), JSON.stringify([])]) {
        await api("/account/model-secrets/CODEX_AUTH_JSON", {
          method: "PUT",
          body: { value },
          status: 400,
        });
      }

      // A run may rotate it, but only its own user's, and only secrets that
      // rotate at all.
      const { data: sessionRes } = await api("/sessions", {
        workspace: a,
        method: "POST",
        body: { title: "ChatGPT sign-in rotation test" },
        status: 201,
      });
      const { runId, runToken } = await runOf(sessionRes.session.id);
      const rotate = (token, name, value) =>
        fetch(new URL(`/api/runner/runs/${runId}/model-secrets/${name}`, baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Cookie: "" },
          body: JSON.stringify({ value }),
        });
      assert.equal((await rotate(runToken, "CODEX_AUTH_JSON", refreshed)).status, 204);
      assert.equal((await rotate(runToken, "OPENAI_API_KEY", "sk-new")).status, 400);
      assert.equal((await rotate("wrong", "CODEX_AUTH_JSON", refreshed)).status, 404);

      const { data } = await api(`/runner/runs/${runId}`, {
        headers: { Authorization: `Bearer ${runToken}`, Cookie: "" },
      });
      assert.equal(data.assignment.modelSecrets.CODEX_AUTH_JSON, refreshed);

      await api("/account/model-secrets/CODEX_AUTH_JSON", { method: "DELETE", status: 204 });
    });

    await t.test("removing a secret", async () => {
      await api("/account/model-secrets/OPENCODE_API_KEY", { method: "DELETE", status: 204 });
      await api("/account/model-secrets/OPENCODE_API_KEY", { method: "DELETE", status: 404 });
      const list = await api("/account/model-secrets");
      assert.deepEqual(list.data.secrets.map((secret) => secret.name), ["CLAUDE_CODE_OAUTH_TOKEN"]);
    });
  } finally {
    try {
      for (const id of workspaceIds) {
        await sql`delete from runs where session_id in (select id from sessions where workspace_id = ${id})`;
        await sql`delete from session_events where session_id in (select id from sessions where workspace_id = ${id})`;
        await sql`delete from messages where session_id in (select id from sessions where workspace_id = ${id})`;
        await sql`delete from subagents where workspace_id = ${id}`;
        await sql`delete from sessions where workspace_id = ${id}`;
        await sql`delete from workspaces where id = ${id}`;
      }
    } finally {
      // account_model_secrets go with the user (on delete cascade).
      if (userId) await sql`delete from users where id = ${userId}`;
    }
  }
});
