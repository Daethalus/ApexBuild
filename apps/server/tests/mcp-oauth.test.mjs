import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";


// OAuth for MCP clients over HTTP, up to the access token. The MCP endpoint
// itself comes with `@apex/mcp`.
const { baseUrl } = await startTestServer();
const RESOURCE = `${baseUrl}/mcp`;
const REDIRECT = "http://localhost:45454/callback";

test("MCP clients sign in with OAuth", { timeout: 180_000 }, async (t) => {
  const userIds = [];
  const clientIds = [];

  async function call(path, { cookie, token, method = "GET", json, form, headers = {}, status = 200 } = {}) {
    const response = await fetch(new URL(path, baseUrl), {
      method,
      redirect: "manual",
      headers: {
        ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      ...(form !== undefined ? { body: new URLSearchParams(form) } : {}),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text.slice(0, 500)}`);
    return response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : { text, headers: response.headers };
  }

  async function signUp(name) {
    const email = `mcp-oauth-${randomUUID()}@example.com`;
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "test-password-123", name }),
    });
    assert.equal(response.status, 201);
    const { user } = await response.json();
    userIds.push(user.id);
    return { email, id: user.id, cookie: response.headers.getSetCookie()[0].split(";")[0] };
  }

  async function register(name = "Test client", redirectUris = [REDIRECT]) {
    const client = await call("/api/oauth/register", {
      method: "POST",
      json: { client_name: name, redirect_uris: redirectUris, token_endpoint_auth_method: "client_secret_post" },
      status: 201,
    });
    clientIds.push(client.client_id);
    return client;
  }

  /** A request as a client makes it, with its verifier kept aside. */
  function authorization(clientId, changes = {}) {
    const verifier = randomBytes(32).toString("base64url");
    const params = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: RESOURCE,
      state: "state-1",
      ...changes,
    };
    return { verifier, params: Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)) };
  }

  /** The user allows the client; returns the form that exchanges the code. */
  async function allow(user, clientId) {
    const { verifier, params } = authorization(clientId);
    const { redirectTo } = await call("/api/oauth/authorize", {
      cookie: user.cookie,
      method: "POST",
      json: { ...params, decision: "allow" },
    });
    const back = new URL(redirectTo);
    assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
    assert.equal(back.searchParams.get("state"), "state-1");
    assert.equal(back.searchParams.get("iss"), new URL(baseUrl).origin);
    return {
      grant_type: "authorization_code",
      client_id: clientId,
      code: back.searchParams.get("code"),
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
    };
  }

  const token = (form, status = 200) => call("/api/oauth/token", { method: "POST", form, status });
  const refresh = (clientId, refreshToken, status) =>
    token({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken }, status);

  try {
    const alice = await signUp("Alice");
    const bob = await signUp("Bob");

    await t.test("the page refuses unknown clients, foreign redirects and other MCP servers", async () => {
      const client = await register();
      const refused = async (params) => {
        const { error } = await call(`/api/oauth/authorize?${new URLSearchParams(params)}`, { status: 400 });
        assert.ok(error);
        await call("/api/oauth/authorize", {
          cookie: alice.cookie,
          method: "POST",
          json: { ...params, decision: "allow" },
          status: 400,
        });
      };
      const asked = await call(`/api/oauth/authorize?${new URLSearchParams(authorization(client.client_id).params)}`);
      assert.equal(asked.appName, "Test client");
      assert.equal(asked.params.client_id, client.client_id);
      assert.deepEqual(asked.target, { kind: "computer", label: "localhost:45454" });
      await refused(authorization(randomUUID()).params);
      await refused(authorization(client.client_id, { redirect_uri: "https://evil.test/cb" }).params);
      await refused(authorization(client.client_id, { resource: "https://evil.test/mcp" }).params);
      await refused(authorization(client.client_id, { resource: undefined }).params);
      await refused(authorization(client.client_id, { code_challenge: undefined }).params);
    });

    await t.test("only the browser session can allow a client, and only from ApexBuild's own page", async () => {
      const client = await register();
      const json = { ...authorization(client.client_id).params, decision: "allow" };
      const { access_token: accessToken } = await token(await allow(alice, client.client_id));
      await call("/api/oauth/authorize", { method: "POST", json, status: 401 });
      await call("/api/oauth/authorize", { token: accessToken, method: "POST", json, status: 401 });
      await call("/api/oauth/authorize", {
        cookie: alice.cookie,
        method: "POST",
        json,
        headers: { "Sec-Fetch-Site": "same-site" },
        status: 403,
      });
      // The endpoints clients call do work from a browser on another site.
      await call("/api/oauth/register", {
        method: "POST",
        json: {},
        headers: { "Sec-Fetch-Site": "cross-site", Origin: "https://client.test" },
        status: 400,
      });
    });

    await t.test("denying sends access_denied and creates nothing", async () => {
      const client = await register();
      const { redirectTo } = await call("/api/oauth/authorize", {
        cookie: alice.cookie,
        method: "POST",
        json: { ...authorization(client.client_id).params, decision: "deny" },
      });
      assert.equal(new URL(redirectTo).searchParams.get("error"), "access_denied");
      const rows = await sql`select id from mcp_oauth_grants where client_id = ${client.client_id}`;
      assert.equal(rows.length, 0);
    });

    await t.test("an access token acts as its user but can't manage the account", async () => {
      const client = await register();
      const tokens = await token(await allow(alice, client.client_id));
      assert.equal(tokens.token_type, "Bearer");
      assert.equal(tokens.expires_in, 3600);
      assert.equal((await call("/api/auth/me", { token: tokens.access_token })).user.email, alice.email);
      for (const path of ["/api/api-keys", "/api/connected-apps"]) {
        await call(path, { token: tokens.access_token, status: 401 });
      }
      // A refresh token is no access token.
      await call("/api/auth/me", { token: tokens.refresh_token, status: 401 });

      const rows = await sql`
        select token_hash from mcp_oauth_tokens t join mcp_oauth_grants g on g.id = t.grant_id
        where g.client_id = ${client.client_id}`;
      assert.equal(rows.length, 3);
      for (const row of rows) assert.match(row.token_hash, /^[0-9a-f]{64}$/);
    });

    await t.test("an expired token can't start a call, but a running one may finish", async () => {
      const client = await register();
      const { access_token: accessToken } = await token(await allow(alice, client.client_id));
      const expire = (ago) => sql`
        update mcp_oauth_tokens set expires_at = now() - ${ago}
        where kind = 'access' and grant_id in (select id from mcp_oauth_grants where client_id = ${client.client_id})`;
      await call("/api/oauth/check", { token: accessToken, status: 204 });
      await expire(16 * 60_000);
      await call("/api/oauth/check", { token: accessToken, status: 401 });
      await call("/api/auth/me", { token: accessToken });
      await expire(21 * 60_000);
      await call("/api/auth/me", { token: accessToken, status: 401 });
    });

    await t.test("a code needs its client, verifier and redirect URI, once", async () => {
      const client = await register();
      const other = await register("Other client");
      const form = await allow(alice, client.client_id);
      const error = async (changes, status = 400) => (await token({ ...form, ...changes }, status)).error;
      assert.equal(await error({ client_id: randomUUID() }, 401), "invalid_client");
      assert.equal(await error({ client_id: other.client_id }), "invalid_grant");
      assert.equal(await error({ code_verifier: "x".repeat(43) }), "invalid_grant");
      assert.equal(await error({ redirect_uri: "http://localhost:1/callback" }), "invalid_grant");
      assert.equal(await error({ resource: "https://evil.test/mcp" }), "invalid_target");
      assert.equal(await error({ grant_type: "password" }), "unsupported_grant_type");

      const tokens = await token(form);
      // Used again, it was copied: everything issued from it stops.
      assert.equal(await error({}), "invalid_grant");
      await call("/api/auth/me", { token: tokens.access_token, status: 401 });
      assert.equal((await refresh(client.client_id, tokens.refresh_token, 400)).error, "invalid_grant");
    });

    await t.test("two exchanges of one code at once: one wins", async () => {
      const client = await register();
      const form = await allow(alice, client.client_id);
      const responses = await Promise.all(
        [1, 2].map(() =>
          fetch(new URL("/api/oauth/token", baseUrl), { method: "POST", body: new URLSearchParams(form) })
        )
      );
      assert.deepEqual(responses.map((response) => response.status).sort(), [200, 400]);
    });

    await t.test("refresh tokens rotate; a late reuse disconnects the client", async () => {
      const client = await register();
      const first = await token(await allow(alice, client.client_id));
      const second = await refresh(client.client_id, first.refresh_token);
      assert.notEqual(second.refresh_token, first.refresh_token);
      // Two windows refreshing at once both keep working.
      const twin = await refresh(client.client_id, first.refresh_token);
      await call("/api/auth/me", { token: second.access_token });
      await call("/api/auth/me", { token: twin.access_token });
      // The previous access token isn't cut off by the refresh.
      await call("/api/auth/me", { token: first.access_token });

      await sql`
        update mcp_oauth_tokens set used_at = now() - 120000
        where used_at is not null and grant_id in (
          select id from mcp_oauth_grants where client_id = ${client.client_id})`;
      assert.equal((await refresh(client.client_id, first.refresh_token, 400)).error, "invalid_grant");
      await call("/api/auth/me", { token: second.access_token, status: 401 });
      assert.equal((await refresh(client.client_id, second.refresh_token, 400)).error, "invalid_grant");
    });

    await t.test("a client can revoke its own sign-in, and no other's", async () => {
      const client = await register();
      const other = await register("Other client");
      const tokens = await token(await allow(alice, client.client_id));
      const revoke = (clientId) =>
        call("/api/oauth/revoke", { method: "POST", form: { token: tokens.refresh_token, client_id: clientId } });
      await revoke(other.client_id);
      await call("/api/auth/me", { token: tokens.access_token });
      await revoke(client.client_id);
      await call("/api/auth/me", { token: tokens.access_token, status: 401 });
      await revoke(client.client_id);
    });

    await t.test("clients nobody allowed are forgotten after a day; allowed ones stay", async () => {
      const unused = await register("Unused");
      const used = await register("Used");
      await allow(alice, used.client_id);
      await sql`
        update mcp_oauth_clients set created_at = now() - 172800000
        where id in (${unused.client_id}, ${used.client_id})`;
      await register("Newcomer");
      const rows = await sql`select id from mcp_oauth_clients where id in (${unused.client_id}, ${used.client_id})`;
      assert.deepEqual(rows.map((row) => row.id), [used.client_id]);
    });
  } finally {
    if (clientIds.length) await sql`delete from mcp_oauth_clients where id in ${sql(clientIds)}`;
    if (userIds.length) await sql`delete from users where id in ${sql(userIds)}`;
  }
});
