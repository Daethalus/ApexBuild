// Model secrets: each user's own, the settings API
// and the runner assignment, which carries the session user's secrets
// (which one comes first: model-secret-choice.test.mjs). Runs against a
// local app (`APEX_TEST_URL`). Each test workspace
// is removed in finally; existing workspaces are never edited.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";


const { baseUrl } = await startTestServer();

// The server runs in this process. Nothing it asks a provider leaves it.
const providers = {};
const { fetch: real } = globalThis;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith(String(baseUrl))) return real(input, init);
  if (providers[url]) return Response.json(providers[url]);
  throw new TypeError(`fetch failed: ${url}`);
};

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

  /** Add a model secret, for this user or whoever `headers` signs in. */
  const add = (name, value, { label, ...options } = {}) =>
    api("/account/model-secrets", { method: "POST", body: { name, value, label }, status: 201, ...options });

  ({ cookie: authCookie, userId } = await signUp());

  try {
    const { slug: a, id: aId } = await createWorkspace(`Model secrets A ${randomUUID()}`);

    await t.test("secrets are each member's own and never returned", async () => {
      const empty = await api("/account/model-secrets");
      assert.deepEqual(empty.data.secrets, []);
      assert.equal(typeof empty.data.developmentKey, "boolean");

      const { data, text } = await add("CLAUDE_CODE_OAUTH_TOKEN", `  ${oauthToken}\n`);
      assert.equal(data.secret.name, "CLAUDE_CODE_OAUTH_TOKEN");
      assert.equal(data.secret.hint, oauthToken.slice(-4));
      assert.equal(data.secret.readable, true);
      assert.ok(!text.includes(oauthToken));

      const { data: old } = await add("OPENCODE_API_KEY", "sk-old");
      const replaced = await api(`/account/model-secrets/${old.secret.id}`, {
        method: "PATCH",
        body: { value: opencodeKey },
      });
      assert.equal(replaced.data.secret.hint, opencodeKey.slice(-4));
      assert.equal(replaced.data.secret.id, old.secret.id);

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

      // Another member of the same workspace doesn't see them.
      const other = await signUp();
      await sql`
        insert into workspace_members (workspace_id, user_id, role)
        values (${aId}, ${other.userId}, 'member')`;
      const theirs = await api("/account/model-secrets", { headers: { Cookie: other.cookie } });
      assert.deepEqual(theirs.data.secrets, []);
      // Nor can they touch them.
      const [mine] = list.data.secrets;
      for (const options of [{ method: "PATCH", body: { label: "Theirs" } }, { method: "DELETE" }]) {
        await api(`/account/model-secrets/${mine.id}`, { ...options, headers: { Cookie: other.cookie }, status: 404 });
      }
      await sql`delete from users where id = ${other.userId}`;
    });

    await t.test("another secret of a provider is added, never put in place of one", async () => {
      const other = await signUp();
      const as = { headers: { Cookie: other.cookie } };
      const labels = async () => (await api("/account/model-secrets", as)).data.secrets.map((secret) => secret.label);

      const first = await add("ANTHROPIC_API_KEY", "sk-ant-first-1111", as);
      const second = await add("ANTHROPIC_API_KEY", "sk-ant-second-2222", as);
      assert.notEqual(second.data.secret.id, first.data.secret.id);
      await add("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-work", { ...as, label: "  Work  " });
      await add("OPENAI_API_KEY", "sk-openai", as);
      // Each has a name of its own, and they stay in the order they were added.
      assert.deepEqual(await labels(), ["API key", "API key 2", "Work", "API key"]);
      const { data } = await api("/account/model-secrets", as);
      assert.deepEqual(data.secrets.slice(0, 2).map((secret) => secret.hint), ["1111", "2222"]);

      // The same value twice would count one plan as two.
      const again = await add("ANTHROPIC_API_KEY", "sk-ant-first-1111", { ...as, status: 409 });
      assert.match(again.data.error, /already added this one, as "API key"/);
      const path = `/account/model-secrets/${second.data.secret.id}`;
      await api(path, { ...as, method: "PATCH", body: { value: "sk-ant-first-1111" }, status: 409 });

      const renamed = await api(path, { ...as, method: "PATCH", body: { label: "Personal" } });
      assert.deepEqual([renamed.data.secret.label, renamed.data.secret.hint], ["Personal", "2222"]);
      await api(path, { ...as, method: "PATCH", body: { label: "x".repeat(61) }, status: 400 });
      await api(`/account/model-secrets/${first.data.secret.id}`, { ...as, method: "DELETE", status: 204 });
      assert.deepEqual(await labels(), ["Personal", "Work", "API key"]);
      await sql`delete from users where id = ${other.userId}`;
    });

    await t.test("the strategy is the user's setting", async () => {
      const strategy = async () => (await api("/account/model-secrets")).data.strategy;
      assert.equal(await strategy(), "round-robin");
      await api("/account/model-secrets", { method: "PATCH", body: { strategy: "in-order" } });
      assert.equal(await strategy(), "in-order");
      for (const body of [{ strategy: "random" }, {}, []]) {
        await api("/account/model-secrets", { method: "PATCH", body, status: 400 });
      }
      await api("/account/model-secrets", { method: "PATCH", body: { strategy: "round-robin" } });
    });

    await t.test("the workspace model secrets API is gone", async () => {
      // Secrets are personal now.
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
      await add("NODE_OPTIONS", "--require ./evil.js", { status: 400 });
      for (const value of [undefined, "", "   ", "two words", 42, "x".repeat(10_001)]) {
        await add("ANTHROPIC_API_KEY", value, { status: 400 });
      }
      await api("/account/model-secrets", { method: "POST", body: [], status: 400 });
      for (const id of [randomUUID(), "ANTHROPIC_API_KEY"]) {
        await api(`/account/model-secrets/${id}`, { method: "PATCH", body: { value: "sk-x" }, status: 404 });
        await api(`/account/model-secrets/${id}`, { method: "DELETE", status: 404 });
      }
    });

    /** A running run of `sessionId`, as a runner sees it, and its token. */
    async function runOf(sessionId, runtimes = []) {
      const runId = `run-${randomUUID()}`;
      const runToken = `token-${randomUUID()}`;
      const assignment = {
        runId,
        sessionId,
        prompt: "",
        history: [],
        agent: { id: randomUUID(), name: "Manager", instructions: "", runtimes },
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
        method: "POST",
        body: { workspace: a, title: "Model secrets runner test" },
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
      assert.ok(!JSON.stringify(stored.assignment).includes(oauthToken));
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
      await add("ANTHROPIC_API_KEY", theirKey, { headers: { Cookie: other.cookie } });
      const { data: theirSession } = await api("/sessions", {
        method: "POST",
        body: { workspace: a, title: "Another member's session" },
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

    await t.test("a run gets all of a provider's secrets its runtime can use, the best one first", async () => {
      const { data: work } = await add("ANTHROPIC_API_KEY", "sk-ant-api03-work", { label: "Work" });
      const { data: home } = await add("ANTHROPIC_API_KEY", "sk-ant-api03-home", { label: "Home" });
      const claude = { id: "claude-agent-sdk", name: "Claude", model: { id: "claude-opus-5-5", name: "Opus" } };
      const pi = { id: "pi-coding-agent", name: "Pi", model: { id: "claude-opus-5-5", name: "Opus" } };
      const scripted = { id: "scripted", name: "Scripted", model: { id: "scripted", name: "Scripted" } };
      // What Anthropic says about the subscription; the keys have no limits to ask for.
      const used = (utilization) => {
        providers["https://api.anthropic.com/api/oauth/usage"] = {
          five_hour: { utilization, resets_at: "2199-01-01T00:00:00Z" },
        };
        globalThis.__apexModelUsage = undefined;
      };
      try {
        used(40);
        const start = async () => {
          const { data: created } = await api("/sessions", {
            method: "POST",
            body: { workspace: a, title: "Several secrets" },
            status: 201,
          });
          const { runId, runToken } = await runOf(created.session.id, [claude, scripted, pi]);
          const { data } = await api(`/runner/runs/${runId}`, {
            headers: { Authorization: `Bearer ${runToken}`, Cookie: "" },
          });
          const [run] = await sql`select model_secret_id, assignment from runs where id = ${runId}`;
          assert.ok(!JSON.stringify(run.assignment).includes("sk-ant"));
          return { ...data.assignment, chosen: run.model_secret_id };
        };
        const labels = ({ secretChoices }) => secretChoices.map((choices) => choices.map(({ label }) => label));

        // The plan first, as it costs nothing extra. Pi can't use its token.
        const first = await start();
        assert.deepEqual(labels(first), [["Claude Code OAuth token", "Work", "Home"], [], ["Work", "Home"]]);
        assert.equal(first.chosen, first.secretChoices[0][0].id);
        assert.deepEqual(first.secretChoices[0][0], {
          id: first.chosen,
          name: "CLAUDE_CODE_OAUTH_TOKEN",
          label: "Claude Code OAuth token",
          value: oauthToken,
        });
        assert.deepEqual(first.modelSecrets, {
          CLAUDE_CODE_OAUTH_TOKEN: oauthToken,
          ANTHROPIC_API_KEY: "sk-ant-api03-work",
          OPENCODE_API_KEY: opencodeKey,
        });

        // Used up: the keys take over and take turns, with the plan as the last resort.
        used(100);
        const second = await start();
        assert.deepEqual(labels(second)[0], ["Work", "Home", "Claude Code OAuth token"]);
        assert.equal(second.chosen, work.secret.id);
        const third = await start();
        assert.equal(third.chosen, home.secret.id);
      } finally {
        delete providers["https://api.anthropic.com/api/oauth/usage"];
        globalThis.__apexModelUsage = undefined;
        for (const { secret } of [work, home]) {
          await api(`/account/model-secrets/${secret.id}`, { method: "DELETE", status: 204 });
        }
      }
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
      const another = signedIn.replaceAll("-token", "-token-2");
      const refreshed = JSON.stringify({
        ...JSON.parse(signedIn),
        tokens: { ...JSON.parse(signedIn).tokens, access_token: "new-access-token", refresh_token: "new-refresh-token" },
      });

      const stored = await add("CODEX_AUTH_JSON", signedIn);
      assert.equal(stored.data.secret.hint, "file");
      const second = await add("CODEX_AUTH_JSON", another);
      assert.equal(second.data.secret.label, "ChatGPT sign-in 2");

      // The whole file, not a key; anything else is refused at once.
      for (const value of ["not json", JSON.stringify({ auth_mode: "chatgpt" }), JSON.stringify([])]) {
        await add("CODEX_AUTH_JSON", value, { status: 400 });
      }

      // A run may rotate it, but only its own user's, and only secrets that
      // rotate at all.
      const { data: sessionRes } = await api("/sessions", {
        method: "POST",
        body: { workspace: a, title: "ChatGPT sign-in rotation test" },
        status: 201,
      });
      const codex = { id: "codex-sdk", name: "Codex", model: { id: "gpt-6-sol", name: "GPT-6-Sol" } };
      const { runId, runToken } = await runOf(sessionRes.session.id, [codex]);
      const rotate = (token, name, value, id) =>
        fetch(new URL(`/api/runner/runs/${runId}/model-secrets/${name}`, baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Cookie: "" },
          body: JSON.stringify({ value, id }),
        });
      const values = async () => {
        const { data } = await api(`/runner/runs/${runId}`, {
          headers: { Authorization: `Bearer ${runToken}`, Cookie: "" },
        });
        return new Map(data.assignment.secretChoices[0].map(({ id, value }) => [id, value]));
      };
      // The one it refreshed, not the user's other one.
      const ids = [stored.data.secret.id, second.data.secret.id];
      assert.equal((await rotate(runToken, "CODEX_AUTH_JSON", refreshed, ids[1])).status, 204);
      assert.deepEqual(await values(), new Map([[ids[0], signedIn], [ids[1], refreshed]]));
      assert.equal((await rotate(runToken, "CODEX_AUTH_JSON", refreshed, randomUUID())).status, 404);
      await api(`/account/model-secrets/${ids[1]}`, { method: "DELETE", status: 204 });
      assert.equal((await rotate(runToken, "CODEX_AUTH_JSON", refreshed, ids[1])).status, 404, "it was removed");
      // An older runner doesn't say which.
      assert.equal((await rotate(runToken, "CODEX_AUTH_JSON", refreshed)).status, 204);
      assert.equal((await rotate(runToken, "OPENAI_API_KEY", "sk-new")).status, 400);
      assert.equal((await rotate("wrong", "CODEX_AUTH_JSON", refreshed)).status, 404);

      assert.deepEqual(await values(), new Map([[ids[0], refreshed]]));

      await api(`/account/model-secrets/${ids[0]}`, { method: "DELETE", status: 204 });
    });

    await t.test("removing a secret", async () => {
      const { data } = await api("/account/model-secrets");
      const { id } = data.secrets.find((secret) => secret.name === "OPENCODE_API_KEY");
      await api(`/account/model-secrets/${id}`, { method: "DELETE", status: 204 });
      await api(`/account/model-secrets/${id}`, { method: "DELETE", status: 404 });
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
