// GitHub App tests. The GitHub API part runs against a
// fake `fetch` and always runs; the route part runs against a local app
// (`APEX_TEST_URL`). The route part gives its
// own account the server admin role (`users.server_admin`) while it runs.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { test } from "node:test";

import {
  appJwt,
  authorizeUrl,
  convertManifest,
  createInstallationToken,
  defaultAppName,
  deleteInstallation,
  exchangeUserCode,
  getInstallation,
  GITHUB_APP_PERMISSIONS,
  GitHubAppError,
  gitHubAppManifest,
  listAppInstallations,
  listUserInstallationIds,
  manifestFormAction,
  normalizeOrganization,
  revokeUserToken,
} from "../src/server/github-app.ts";
import { listInstallationRepositories } from "../src/server/git-hosts.ts";

const { baseUrl } = await startTestServer();

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = {
  clientId: "Iv23liTEST",
  privateKey: privateKey.export({ type: "pkcs1", format: "pem" }),
};
const client = { clientId: "Iv23liTEST", clientSecret: "client-secret" };

/** A fake `fetch` answering with `respond(call)` and recording every request. */
function fakeFetch(respond) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    let body;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = Object.fromEntries(new URLSearchParams(init.body));
      }
    }
    const call = { url: new URL(url), init, body };
    calls.push(call);
    const [status, response] = respond(call);
    return new Response(response === undefined ? null : JSON.stringify(response), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetch, calls };
}

const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

const installation = (id, login, extra = {}) => ({
  id,
  account: { login, type: "Organization" },
  repository_selection: "selected",
  suspended_at: null,
  ...extra,
});

test("the app's JWT is RS256, issued by the client id, and valid for under ten minutes", () => {
  const now = Date.UTC(2026, 10, 18, 12, 0, 0);
  const jwt = appJwt(keys, now);
  const [header, payload, signature] = jwt.split(".");
  assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
  const claims = decode(payload);
  assert.equal(claims.iss, "Iv23liTEST");
  assert.equal(claims.iat, now / 1000 - 60);
  assert.equal(claims.exp, now / 1000 + 540);
  const publicKey = createPublicKey(keys.privateKey);
  assert.ok(
    verify("sha256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url"))
  );
  assert.throws(() => appJwt({ clientId: "x", privateKey: "not a key" }), GitHubAppError);
});

test("the manifest makes the server's app with its webhook off and the agents' permissions", () => {
  for (const isPublic of [true, false]) {
    const manifest = gitHubAppManifest({
      origin: "http://localhost:3000/",
      name: "ApexBuild with a name far longer than GitHub allows",
      public: isPublic,
    });
    assert.equal(manifest.public, isPublic);
    assert.equal(manifest.url, "http://localhost:3000");
    assert.equal(manifest.redirect_url, "http://localhost:3000/api/github-app/created");
    assert.deepEqual(manifest.callback_urls, ["http://localhost:3000/api/github-app/authorized"]);
    assert.equal(manifest.setup_url, "http://localhost:3000/api/github-app/installed");
    assert.equal(manifest.setup_on_update, true);
    assert.equal(manifest.request_oauth_on_install, false);
    assert.deepEqual(manifest.hook_attributes, { url: "http://localhost:3000", active: false });
    assert.deepEqual(manifest.default_events, []);
    assert.deepEqual(manifest.default_permissions, GITHUB_APP_PERMISSIONS);
    assert.ok(manifest.name.length <= 34);
  }
  assert.equal(GITHUB_APP_PERMISSIONS.contents, "write");
  assert.equal(GITHUB_APP_PERMISSIONS.pull_requests, "write");
  assert.equal(GITHUB_APP_PERMISSIONS.issues, "write");
  assert.equal(GITHUB_APP_PERMISSIONS.actions, "write");
  assert.equal(GITHUB_APP_PERMISSIONS.workflows, "write");
  assert.equal(GITHUB_APP_PERMISSIONS.checks, "read");
  assert.equal(GITHUB_APP_PERMISSIONS.administration, "write");
  assert.equal(defaultAppName("http://localhost:3000"), "ApexBuild");
  assert.equal(defaultAppName("https://apex.example.com"), "ApexBuild apex.example.com");
  assert.ok(defaultAppName("https://a-very-long-host-name.example.com").length <= 34);
});

test("the manifest goes to the user's or the organization's new-app page, with the state", () => {
  assert.equal(manifestFormAction(null, "s1"), "https://github.com/settings/apps/new?state=s1");
  assert.equal(
    manifestFormAction("acme-inc", "s2"),
    "https://github.com/organizations/acme-inc/settings/apps/new?state=s2"
  );
  assert.equal(normalizeOrganization(""), null);
  assert.equal(normalizeOrganization(" @acme "), "acme");
  for (const bad of ["acme/web", "-acme", "acme--inc", "a".repeat(40), "acme inc", "../x"]) {
    assert.throws(() => normalizeOrganization(bad), (err) => err instanceof GitHubAppError && err.status === 400, bad);
  }
});

test("converting the manifest code reads the app and sends no credentials", async () => {
  const { fetch, calls } = fakeFetch(() => [
    201,
    {
      id: 42,
      slug: "apexagent",
      name: "ApexBuild",
      client_id: "Iv23li42",
      client_secret: "secret",
      webhook_secret: null,
      pem: "-----BEGIN RSA PRIVATE KEY-----",
      owner: { login: "acme", type: "Organization" },
    },
  ]);
  const app = await convertManifest("abc_123", { fetch });
  assert.equal(app.appId, 42);
  assert.equal(app.clientSecret, "secret");
  assert.deepEqual(app.owner, { login: "acme", type: "Organization" });
  assert.equal(calls[0].url.href, "https://api.github.com/app-manifests/abc_123/conversions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[0].init.redirect, "error");

  const expired = fakeFetch(() => [404, { message: "Not Found" }]);
  await assert.rejects(convertManifest("abc", expired), (err) => err.status === 422);
  const never = fakeFetch(() => [500, {}]);
  await assert.rejects(convertManifest("../evil", never), (err) => err.status === 400);
  assert.equal(never.calls.length, 0);
});

test("installations are read with the app's JWT", async () => {
  const pages = [
    Array.from({ length: 100 }, (_, i) => installation(i + 1, `org${i}`)),
    [installation(500, "acme", { account: { login: "ada", type: "User" }, suspended_at: "2026-11-01T00:00:00Z" })],
  ];
  const { fetch, calls } = fakeFetch(({ url }) => [200, pages[Number(url.searchParams.get("page")) - 1] ?? []]);
  const all = await listAppInstallations(keys, { fetch });
  assert.equal(all.length, 101);
  assert.equal(calls.length, 2);
  for (const { url, init } of calls) {
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(url.pathname, "/app/installations");
    assert.match(init.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  }
  assert.deepEqual(all.at(-1), {
    id: 500,
    account: "ada",
    accountType: "User",
    repositorySelection: "selected",
    suspended: true,
  });

  const one = fakeFetch(() => [200, installation(7, "acme", { repository_selection: "all" })]);
  assert.deepEqual(await getInstallation(keys, 7, one), {
    id: 7,
    account: "acme",
    accountType: "Organization",
    repositorySelection: "all",
    suspended: false,
  });
  assert.equal(one.calls[0].url.pathname, "/app/installations/7");
  const gone = fakeFetch(() => [404, { message: "Not Found" }]);
  assert.equal(await getInstallation(keys, 7, gone), null);

  const rejected = fakeFetch(() => [401, { message: "A JSON web token could not be decoded" }]);
  await assert.rejects(listAppInstallations(keys, rejected), /rejected the app's key/);
});

test("installation tokens ask for one repository and one permission", async () => {
  const { fetch, calls } = fakeFetch(() => [
    201,
    { token: "ghs_minted", expires_at: "2026-11-18T13:00:00Z", permissions: { contents: "read" } },
  ]);
  const minted = await createInstallationToken(
    keys,
    7,
    { repositories: ["web"], permissions: { contents: "read" } },
    { fetch }
  );
  assert.equal(minted.token, "ghs_minted");
  assert.equal(minted.expiresAt.toISOString(), "2026-11-18T13:00:00.000Z");
  assert.equal(calls[0].url.href, "https://api.github.com/app/installations/7/access_tokens");
  assert.deepEqual(calls[0].body, { repositories: ["web"], permissions: { contents: "read" } });

  const notGranted = fakeFetch(() => [
    422,
    { message: "There is at least one repository that does not exist or is not accessible to the parent installation." },
  ]);
  await assert.rejects(
    createInstallationToken(keys, 7, { repositories: ["web"], permissions: { contents: "read" } }, notGranted),
    (err) => err.status === 422 && /web isn't one of the repositories/.test(err.message)
  );
  // The app asks for `workflows` but the installation's owner never approved it.
  const unapproved = fakeFetch(() => [422, { message: "The permissions requested are not granted to this installation." }]);
  await assert.rejects(
    createInstallationToken(
      keys,
      7,
      { repositories: ["web"], permissions: { contents: "write", workflows: "write" } },
      unapproved
    ),
    (err) =>
      err.status === 422 &&
      err.reason === "permissions" &&
      /contents: write, workflows: write/.test(err.message) &&
      !/isn't one of the repositories/.test(err.message)
  );
  const gone = fakeFetch(() => [404, { message: "Not Found" }]);
  await assert.rejects(createInstallationToken(keys, 7, { permissions: { metadata: "read" } }, gone), (err) => err.status === 404);
  const suspended = fakeFetch(() => [403, { message: "This installation has been suspended" }]);
  await assert.rejects(createInstallationToken(keys, 7, { permissions: { metadata: "read" } }, suspended), /suspended/);
});

test("uninstalling treats a missing installation as done", async () => {
  const ok = fakeFetch(() => [204, undefined]);
  assert.equal(await deleteInstallation(keys, 7, ok), true);
  assert.equal(ok.calls[0].init.method, "DELETE");
  assert.equal(ok.calls[0].url.pathname, "/app/installations/7");
  const gone = fakeFetch(() => [404, { message: "Not Found" }]);
  assert.equal(await deleteInstallation(keys, 7, gone), false);
});

test("a user's authorization is used once to list their installations, then revoked", async () => {
  const url = new URL(authorizeUrl("Iv23liTEST", "http://localhost:3000/api/github-app/authorized", "st"));
  assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), "Iv23liTEST");
  assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:3000/api/github-app/authorized");
  assert.equal(url.searchParams.get("state"), "st");

  const exchange = fakeFetch(() => [200, { access_token: "ghu_user", token_type: "bearer" }]);
  assert.equal(await exchangeUserCode(client, "code1", "http://x/api/github-app/authorized", exchange), "ghu_user");
  assert.equal(exchange.calls[0].url.href, "https://github.com/login/oauth/access_token");
  assert.equal(exchange.calls[0].init.method, "POST");
  assert.deepEqual(exchange.calls[0].body, {
    client_id: "Iv23liTEST",
    client_secret: "client-secret",
    code: "code1",
    redirect_uri: "http://x/api/github-app/authorized",
  });
  // GitHub answers 200 with an error body for a bad code.
  const bad = fakeFetch(() => [200, { error: "bad_verification_code", error_description: "The code is incorrect." }]);
  await assert.rejects(exchangeUserCode(client, "x", "http://x", bad), (err) => err.status === 422 && /incorrect/.test(err.message));

  const list = fakeFetch(() => [200, { total_count: 2, installations: [{ id: 7 }, { id: 9 }, { nope: 1 }] }]);
  assert.deepEqual(await listUserInstallationIds("ghu_user", list), [7, 9]);
  assert.equal(list.calls[0].url.href, "https://api.github.com/user/installations?per_page=100&page=1");
  assert.equal(list.calls[0].init.headers.Authorization, "Bearer ghu_user");

  const revoke = fakeFetch(() => [204, undefined]);
  await revokeUserToken(client, "ghu_user", revoke);
  assert.equal(revoke.calls[0].url.href, "https://api.github.com/applications/Iv23liTEST/token");
  assert.equal(revoke.calls[0].init.method, "DELETE");
  assert.equal(
    revoke.calls[0].init.headers.Authorization,
    `Basic ${Buffer.from("Iv23liTEST:client-secret").toString("base64")}`
  );
  assert.deepEqual(revoke.calls[0].body, { access_token: "ghu_user" });
});

test("the installation's repositories are listed page by page, none read-only", async () => {
  const repo = (name, pushedAt) => ({
    full_name: `acme/${name}`,
    html_url: `https://github.com/acme/${name}`,
    description: null,
    private: true,
    archived: false,
    pushed_at: pushedAt,
    permissions: { push: false },
  });
  const first = Array.from({ length: 100 }, (_, i) => repo(`r${i}`, "2026-01-01T00:00:00Z"));
  const { fetch, calls } = fakeFetch(({ url }) => {
    const page = Number(url.searchParams.get("page"));
    return [200, { total_count: 101, repositories: page === 1 ? first : [repo("web", "2026-11-01T00:00:00Z")] }];
  });
  const list = await listInstallationRepositories("ghs_list", { fetch });
  assert.equal(calls.length, 2);
  for (const { url, init } of calls) {
    assert.equal(url.pathname, "/installation/repositories");
    assert.equal(init.headers.Authorization, "Bearer ghs_list");
  }
  assert.equal(list.repositories.length, 101);
  assert.equal(list.repositories[0].fullName, "acme/web");
  assert.ok(list.repositories.every((r) => r.readOnly === false));
});

test("GitHub App routes", { timeout: 120_000 }, async (t) => {
  const userIds = [];
  const workspaceIds = [];

  async function register(name) {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `test-${randomUUID()}@example.com`, password: "test-password-123", name }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    userIds.push(JSON.parse(text).user.id);
    return { cookie: response.headers.getSetCookie()[0].split(";")[0], id: JSON.parse(text).user.id };
  }

  function client(cookie) {
    return async (path, { method = "GET", body, cookies = [], status = 200 } = {}) => {
      const response = await fetch(new URL(`/api${path}`, baseUrl), {
        method,
        headers: { "Content-Type": "application/json", Cookie: [cookie, ...cookies].join("; ") },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
      });
      const redirect = response.status >= 300 && response.status < 400;
      const text = response.status === 204 || redirect ? "" : await response.text();
      assert.equal(response.status, status, `${method} ${path}: ${text}`);
      return {
        data: text ? JSON.parse(text) : undefined,
        response,
        location: redirect ? new URL(response.headers.get("location"), baseUrl) : null,
        cookie: (name) => response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)),
      };
    };
  }

  // A leftover app from an aborted run would make "create" a 409.
  await sql`delete from git_credentials where kind = 'github-app'`;
  await sql`delete from github_app`;

  const admin = await register("Server admin");
  await sql`update users set server_admin = true where id = ${admin.id}`;
  const member = await register("Not a server admin");
  const asAdmin = client(admin.cookie);
  const asMember = client(member.cookie);

  try {
    const { data: me } = await asAdmin("/auth/me");
    assert.equal(me.user.serverAdmin, true, "the account has the server admin role");
    const { data: other } = await asMember("/auth/me");
    assert.equal(other.user.serverAdmin, false);

    const { data: created } = await asAdmin("/workspaces", {
      method: "POST",
      body: { name: `GitHub App test ${randomUUID().slice(0, 8)}` },
      status: 201,
    });
    const workspaceId = created.workspace.id;
    const workspaceSlug = created.workspace.slug;
    workspaceIds.push(workspaceId);

    await t.test("only server admins create the app, and nothing is stored until GitHub answers", async () => {
      assert.deepEqual((await asAdmin("/github-app")).data, { app: null });
      await asMember("/github-app", { method: "POST", body: {}, status: 403 });

      const { data, cookie } = await asAdmin("/github-app", {
        method: "POST",
        body: { organization: "acme", name: "ApexBuild test", public: false },
      });
      const action = new URL(data.action);
      assert.equal(action.origin + action.pathname, "https://github.com/organizations/acme/settings/apps/new");
      const state = action.searchParams.get("state");
      assert.ok(state && state.length >= 32);
      const manifest = JSON.parse(data.manifest);
      assert.equal(manifest.public, false);
      assert.equal(manifest.name, "ApexBuild test");
      assert.equal(manifest.redirect_url, new URL("/api/github-app/created", baseUrl).href);
      assert.deepEqual(manifest.callback_urls, [new URL("/api/github-app/authorized", baseUrl).href]);
      const stateCookie = cookie("apex_github_app_state");
      assert.ok(stateCookie.startsWith(`apex_github_app_state=${state}.private;`), stateCookie);
      assert.match(stateCookie, /Path=\/(;|$)/i);
      assert.match(stateCookie, /HttpOnly/i);

      // From the welcome setup it comes back there, whatever became of it; nowhere else can be asked for.
      for (const [returnTo, value, landing] of [
        ["/onboarding", "onboarding", "/onboarding"],
        ["https://evil.example/", "settings", "/settings/github-app"],
        [undefined, "settings", "/settings/github-app"],
      ]) {
        const started = await asAdmin("/github-app", { method: "POST", body: { returnTo } });
        const back = started.cookie("apex_github_return").split(";")[0];
        assert.equal(back, `apex_github_return=${value}`);
        const { location } = await asAdmin("/github-app/created?code=abc&state=other", { cookies: [back], status: 307 });
        assert.equal(location.pathname, landing);
        assert.match(location.searchParams.get("githubError"), /expired|another browser/);
      }

      await asAdmin("/github-app", { method: "POST", body: { organization: "not/an/org" }, status: 400 });

      // The code is refused without the admin's state cookie, or with another state.
      for (const cookies of [[], [`apex_github_app_state=other.public`], [`apex_github_app_state=${state}.sideways`]]) {
        const { location } = await asAdmin(`/github-app/created?code=abc&state=${state}`, { cookies, status: 307 });
        assert.equal(location.pathname, "/settings/github-app");
        assert.match(location.searchParams.get("githubError"), /expired|another browser/);
      }
      const { location } = await asMember(`/github-app/created?code=abc&state=${state}`, {
        cookies: [`apex_github_app_state=${state}.public`],
        status: 307,
      });
      assert.match(location.searchParams.get("githubError"), /server admins/);
      assert.equal((await sql`select count(*) as count from github_app`)[0].count, 0);
    });

    // An app as if GitHub had created it. Its key can't be read: these tests never reach GitHub.
    await sql`
      insert into github_app (id, app_id, slug, name, client_id, owner_login, owner_type, public,
        private_key_ciphertext, client_secret_ciphertext, created_by)
      values (1, 42, 'apexagent-test', 'ApexBuild test', 'Iv23li42', 'acme', 'Organization', false,
        'v1:not:a:key', 'v1:not:a:secret', ${admin.id})
    `;

    await t.test("anyone signed in sees the app's summary, never its secrets", async () => {
      const { data } = await asMember("/github-app?installations=1");
      assert.deepEqual(data, {
        app: {
          slug: "apexagent-test",
          name: "ApexBuild test",
          owner: "acme",
          ownerType: "Organization",
          public: false,
          appUrl: "https://github.com/apps/apexagent-test",
          settingsUrl: "https://github.com/organizations/acme/settings/apps/apexagent-test",
          installUrl: "https://github.com/apps/apexagent-test/installations/new",
        },
      });
      const { data: adminView } = await asAdmin("/github-app?installations=1");
      assert.equal(typeof adminView.installationsError, "string");
      assert.ok(!JSON.stringify(adminView).includes("v1:not"));
      await asAdmin("/github-app", { method: "POST", body: {}, status: 409 });
    });

    await t.test("connecting sends the user to authorize, with their id in a cookie", async () => {
      const { location, cookie } = await asMember(`/account/github/connect`, { status: 307 });
      assert.equal(location.origin + location.pathname, "https://github.com/login/oauth/authorize");
      assert.equal(location.searchParams.get("client_id"), "Iv23li42");
      assert.equal(location.searchParams.get("redirect_uri"), new URL("/api/github-app/authorized", baseUrl).href);
      const state = location.searchParams.get("state");
      const connect = cookie("apex_github_connect");
      assert.ok(connect.startsWith(`apex_github_connect=${member.id}.${state};`), connect);
      assert.match(connect, /Path=\/(;|$)/i);

      // Starting from the welcome setup uses the same GitHub callback URL; the
      // destination rides in a cookie, not in GitHub's redirect link.
      const welcome = await asMember(`/account/github/connect?returnTo=%2Fonboarding`, { status: 307 });
      assert.equal(welcome.location.searchParams.get("redirect_uri"), new URL("/api/github-app/authorized", baseUrl).href);
      const welcomeState = welcome.location.searchParams.get("state");
      const welcomeReturn = welcome.cookie("apex_github_return").split(";")[0];
      assert.equal(welcomeReturn, "apex_github_return=onboarding");
      // A failed callback on that flow returns to onboarding, not settings.
      const { location: welcomeError } = await asMember(`/github-app/authorized?code=abc&state=${welcomeState}`, {
        cookies: [welcomeReturn],
        status: 307,
      });
      assert.equal(welcomeError.pathname, "/onboarding");
      assert.match(welcomeError.searchParams.get("githubError"), /expired|another browser/);
      // Resuming the connect route (GitHub's setup URL does, without a query)
      // keeps the welcome destination from the cookie.
      const { location: welcomeResumed, cookie: resumedCookie } = await asMember("/account/github/connect", {
        cookies: [welcomeReturn],
        status: 307,
      });
      assert.equal(welcomeResumed.origin + welcomeResumed.pathname, "https://github.com/login/oauth/authorize");
      assert.equal(resumedCookie("apex_github_return").split(";")[0], "apex_github_return=onboarding");
      // Only the two local destinations are accepted.
      const forged = await asMember("/account/github/connect?returnTo=https%3A%2F%2Fevil.example", { status: 307 });
      assert.equal(forged.cookie("apex_github_return").split(";")[0], "apex_github_return=settings");

      // The old workspace route is gone: git access is each person's own.
      const gone = await fetch(new URL(`/api/workspaces/${workspaceSlug}/github/connect`, baseUrl), {
        headers: { Cookie: member.cookie },
        redirect: "manual",
      });
      assert.equal(gone.status, 404);

      // The callback needs that cookie, with this user's id and the state.
      for (const cookies of [
        [],
        [`apex_github_connect=${member.id}.wrong`],
        [`apex_github_connect=${admin.id}.${state}`],
      ]) {
        const { location: back } = await asMember(`/github-app/authorized?code=abc&state=${state}`, {
          cookies,
          status: 307,
        });
        assert.equal(back.pathname, "/settings/git-access");
        assert.match(back.searchParams.get("githubError"), /expired|another browser/);
      }
      // Someone else's browser cookie doesn't work for the admin either.
      const { location: other } = await asAdmin(`/github-app/authorized?code=abc&state=${state}`, {
        cookies: [`apex_github_connect=${member.id}.${state}`],
        status: 307,
      });
      assert.match(other.searchParams.get("githubError"), /expired|another browser/);

      // GitHub's setup URL brings someone who was connecting back to it.
      const { location: resumed } = await asMember("/github-app/installed?installation_id=7&setup_action=install", {
        cookies: [`apex_github_connect=${member.id}.${state}`],
        status: 307,
      });
      assert.equal(resumed.pathname, "/api/account/github/connect");
      const { location: plain } = await asMember("/github-app/installed?installation_id=7&setup_action=update", {
        status: 307,
      });
      assert.equal(plain.pathname, "/settings/git-access");
    });

    await t.test("only installations the user proved access to can be connected", async () => {
      const { data } = await asAdmin(`/account/github/installations`);
      assert.deepEqual(data, {
        installations: null,
        installUrl: "https://github.com/apps/apexagent-test/installations/new",
      });
      await asAdmin(`/account/github/installations`, {
        method: "POST",
        body: { installationId: 7 },
        status: 403,
      });
      await asAdmin(`/account/github/installations`, {
        method: "POST",
        body: { installationId: 7 },
        cookies: ["apex_github_installations=v1:forged:cookie:value"],
        status: 403,
      });
    });

    await t.test("a connection shows its installation, returns no secrets, and refuses token changes", async () => {
      const credentialId = randomUUID();
      await sql`
        insert into git_credentials (id, user_id, kind, name, host, username)
        values (${credentialId}, ${admin.id}, 'github-app', 'GitHub (acme)', 'github.com', 'x-access-token')
      `;
      await sql`
        insert into github_installations (credential_id, user_id, installation_id, account_login,
          account_type, repository_selection)
        values (${credentialId}, ${admin.id}, 7, 'acme', 'Organization', 'selected')
      `;
      const { data } = await asAdmin(`/account/git-credentials`);
      const connection = data.credentials.find((c) => c.id === credentialId);
      assert.equal(connection.kind, "github-app");
      assert.equal(connection.tokenHint, null);
      assert.equal(connection.readable, false, "the app's key can't be read");
      assert.deepEqual(connection.githubInstallation, {
        account: "acme",
        accountType: "Organization",
        repositorySelection: "selected",
        suspended: false,
        manageUrl: "https://github.com/organizations/acme/settings/installations/7",
        allowWorkflowChanges: false,
      });
      // It's the admin's own: the member neither sees nor changes it.
      const { data: members } = await asMember(`/account/git-credentials`);
      assert.equal(members.credentials.some((c) => c.id === credentialId), false);
      await asMember(`/account/git-credentials/${credentialId}`, {
        method: "PATCH",
        body: { allowWorkflowChanges: true },
        status: 404,
      });
      await asAdmin(`/account/git-credentials/${credentialId}`, {
        method: "PATCH",
        body: { token: "ghp_x" },
        status: 400,
      });
      const { data: toggled } = await asAdmin(`/account/git-credentials/${credentialId}`, {
        method: "PATCH",
        body: { allowWorkflowChanges: true, name: "Acme on GitHub" },
      });
      assert.equal(toggled.credential.name, "Acme on GitHub");
      assert.equal(toggled.credential.githubInstallation.allowWorkflowChanges, true);

      // One connection per person and installation.
      await assert.rejects(
        sql`
          insert into github_installations (credential_id, user_id, installation_id, account_login,
            account_type, repository_selection)
          values (${randomUUID()}, ${admin.id}, 7, 'acme', 'Organization', 'selected')
        `,
        (err) => /UNIQUE|FOREIGN KEY/.test(err.message)
      );

      // The setup URL's installation id binds nothing; a server admin lands on the app's page.
      const { location } = await asAdmin("/github-app/installed?installation_id=7&setup_action=update", {
        status: 307,
      });
      assert.equal(location.pathname, "/settings/github-app");
    });

    await t.test("the database keeps a token's secret set and a connection's empty", async () => {
      await assert.rejects(
        sql`
          insert into git_credentials (user_id, kind, name, host, username)
          values (${admin.id}, 'token', 'No token', 'github.com', 'x-access-token')
        `,
        (err) => /CHECK/.test(err.message)
      );
      await assert.rejects(
        sql`
          insert into git_credentials (user_id, kind, name, host, username, token_ciphertext, token_hint)
          values (${admin.id}, 'github-app', 'Connection with token', 'github.com', 'x', 'v1:a:b:c', 'abcd')
        `,
        (err) => /CHECK/.test(err.message)
      );
      await assert.rejects(sql`insert into github_app (id, app_id, slug, name, client_id, owner_login,
          owner_type, public, private_key_ciphertext, client_secret_ciphertext)
        values (2, 1, 's', 'n', 'c', 'o', 'User', true, 'k', 's')`, (err) => /CHECK/.test(err.message));
    });

    await t.test("deleting the app removes everyone's connections", async () => {
      await asMember("/github-app", { method: "DELETE", status: 403 });
      const { data } = await asAdmin("/github-app", { method: "DELETE" });
      assert.equal(data.connections, 1);
      assert.equal((await sql`select count(*) as count from github_app`)[0].count, 0);
      assert.equal(
        (await sql`select count(*) as count from git_credentials where user_id = ${admin.id} and kind = 'github-app'`)[0].count,
        0
      );
      assert.deepEqual((await asAdmin("/github-app")).data, { app: null });
      const { location } = await asAdmin(`/account/github/connect`, { status: 307 });
      assert.equal(location.pathname, "/settings/git-access");
      assert.match(location.searchParams.get("githubError"), /server admin needs to create/);
    });
  } finally {
    try {
      await sql`delete from github_app`;
      for (const id of workspaceIds) {
        await sql`delete from workspaces where id = ${id}`;
      }
    } finally {
      for (const id of userIds) await sql`delete from users where id = ${id}`;
    }
  }
});
