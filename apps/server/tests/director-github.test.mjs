// The director's GitHub tools (docs/github-app.md §8), end to end against the
// test database with GitHub faked at `fetch`: which workspace and connection
// a call goes through, the repositories and permissions its token asks for
// by the caller's role, and the user's confirmation of a destructive call.
// Skipped when the test database can't be reached, or when it already has a
// GitHub App (the row is a singleton this test must not replace).
//
//   npm run db:test -w app
//   npm run test:director-github -w app
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
const hasApp = reachable && (await sql`select 1 from github_app`).length > 0;
const skip = !reachable
  ? "the test database isn't reachable"
  : hasApp
    ? "the test database already has a GitHub App"
    : false;

const { githubTools } = await import("../src/server/platform-tools/github.ts");
const { ToolError } = await import("../src/server/platform-tools/types.ts");
const { encryptSecret } = await import("../src/server/secrets.ts");

const APP_ID = 900_000 + randomInt(99_999);
const INSTALLATION_ID = 7_000_000 + randomInt(999_999);
const GRANTED = {
  metadata: "read",
  contents: "write",
  workflows: "write",
  issues: "write",
  pull_requests: "write",
  administration: "write",
  members: "read",
};

/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
const userIds = [];
let admin;
let member;
let unconnected;
let outsider;
let workspace;
let bare;
let connection;
let createdApp = false;

/** Every request the fake GitHub received, and what it answers to the API calls. */
const requests = [];
let tokens = 0;
const realFetch = globalThis.fetch;

function fakeGitHub(url, init = {}) {
  const target = new URL(url);
  const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  requests.push({ method: init.method ?? "GET", path: `${target.pathname}${target.search}`, body, headers: init.headers ?? {} });
  const reply = (status, value) =>
    new Response(value === undefined ? null : JSON.stringify(value), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  if (target.pathname === `/app/installations/${INSTALLATION_ID}` && (init.method ?? "GET") === "GET") {
    return reply(200, {
      id: INSTALLATION_ID,
      account: { login: "acme", type: "Organization" },
      repository_selection: "selected",
      permissions: GRANTED,
    });
  }
  if (target.pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`) {
    tokens++;
    return reply(201, { token: `ghs_test${tokens}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  }
  if (init.method === "PATCH" && target.pathname === "/repos/acme/web") {
    return reply(403, { message: "Resource not accessible by integration" });
  }
  if (init.method === "DELETE") return new Response(null, { status: 204 });
  return reply(200, { ok: true, path: target.pathname });
}

const tokenRequests = () => requests.filter((r) => r.path.endsWith("/access_tokens"));
const apiCalls = () => requests.filter((r) => !r.path.startsWith("/app/"));

async function user(name) {
  const [row] = await sql`
    insert into users (email, name) values (${`gh-director-${randomUUID()}@example.com`}, ${name})
    returning id`;
  userIds.push(row.id);
  return row;
}

async function insertWorkspace(name) {
  const [row] = await sql`
    insert into workspaces (name, slug) values (${name}, ${`gh-director-${randomUUID().slice(0, 8)}`})
    returning id, slug, name`;
  return row;
}

/** A director session of `userId`, anchored to `workspaceId`, and a context for its run. */
async function directorSession(userId, workspaceId) {
  const [session] = await sql`
    insert into sessions (workspace_id, user_id, title, kind)
    values (${workspaceId}, ${userId}, 'Director', 'director') returning id`;
  return session.id;
}

const ctxFor = (userId, sessionId, anchor = workspace) => {
  const agent = { id: randomUUID(), name: "Director" };
  const runId = `run-${randomUUID()}`;
  return {
    run: { id: runId },
    sessionId: sessionId ?? randomUUID(),
    userId,
    workspaceId: anchor.id,
    workspaceSlug: anchor.slug,
    role: "director",
    agent,
    actor: { kind: "agent", agent, runId, sessionId },
    subagent: null,
    waitMs: null,
  };
};

let position = 0;
async function say(sessionId, role, text) {
  position += 10;
  await sql`
    insert into messages (session_id, id, position, role, versions)
    values (${sessionId}, ${`msg-${randomUUID()}`}, ${position}, ${role}, ${sql.json([text])})`;
}

const api = (ctx, input) => githubTools.githubApi(ctx, input, dbModule.db()).then(JSON.parse);
const connections = (ctx, input = {}) =>
  githubTools.listGitHubConnections(ctx, input, dbModule.db()).then(JSON.parse);

async function errorOf(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof ToolError, `expected a ToolError, got ${err?.stack ?? err}`);
    return err.message;
  }
  assert.fail("expected a ToolError");
}

before(async () => {
  if (skip) return;
  dbModule = await import("../src/server/db/index.ts");
  admin = await user("Ada Admin");
  member = await user("Max Member");
  unconnected = await user("Una Unconnected");
  outsider = await user("Oli Outsider");
  workspace = await insertWorkspace("GitHub director");
  bare = await insertWorkspace("GitHub director, no connection");
  await sql`
    insert into workspace_members (workspace_id, user_id, role) values
      (${workspace.id}, ${admin.id}, 'admin'),
      (${workspace.id}, ${member.id}, 'member'),
      (${workspace.id}, ${unconnected.id}, 'admin'),
      (${bare.id}, ${admin.id}, 'admin')`;

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" });
  await sql`
    insert into github_app (id, app_id, slug, name, client_id, owner_login, owner_type, public,
      private_key_ciphertext, client_secret_ciphertext)
    values (1, ${APP_ID}, 'apex-test', 'ApexBuild test', 'Iv23liTEST', 'acme', 'Organization', true,
      ${encryptSecret(pem, `github_app:${APP_ID}:private_key`)},
      ${encryptSecret("secret", `github_app:${APP_ID}:client_secret`)})`;
  createdApp = true;

  // Connections are each person's own: the admin and the member both
  // connected the installation.
  const connect = async (userId) => {
    const [credential] = await sql`
      insert into git_credentials (user_id, kind, name, host, username)
      values (${userId}, 'github-app', 'GitHub (acme)', 'github.com', 'x-access-token')
      returning id`;
    await sql`
      insert into github_installations (credential_id, user_id, installation_id, account_login,
        account_type, repository_selection)
      values (${credential.id}, ${userId}, ${INSTALLATION_ID}, 'acme', 'Organization', 'selected')`;
    return credential.id;
  };
  connection = await connect(admin.id);
  const memberConnection = await connect(member.id);
  // docs is a public clone without a credential.
  const [web, api] = await sql`
    insert into repositories (workspace_id, name, url, default_branch, public) values
      (${workspace.id}, 'web', 'https://github.com/acme/web', 'main', false),
      (${workspace.id}, 'api', 'https://github.com/acme/api', 'main', false),
      (${workspace.id}, 'docs', 'https://github.com/acme/docs', 'main', true)
    returning id`;
  // The admin reaches web and api through their connection; the member only web.
  await sql`
    insert into repository_access (repository_id, user_id, credential_id) values
      (${web.id}, ${admin.id}, ${connection}),
      (${api.id}, ${admin.id}, ${connection}),
      (${web.id}, ${member.id}, ${memberConnection})`;

  globalThis.fetch = async (url, init) => fakeGitHub(url, init);
});

after(async () => {
  globalThis.fetch = realFetch;
  for (const id of userIds) await sql`delete from users where id = ${id}`.catch(() => null);
  for (const row of [workspace, bare]) {
    if (row) await sql`delete from workspaces where id = ${row.id}`.catch(() => null);
  }
  if (createdApp) await sql`delete from github_app where app_id = ${APP_ID}`.catch(() => null);
  if (dbModule) await dbModule.closeDb();
});

test("github_api refuses a workspace the caller can't open, before GitHub hears of it", { skip }, async () => {
  requests.length = 0;
  const message = await errorOf(
    api(ctxFor(outsider.id), { workspace: workspace.slug, method: "GET", path: "/repos/acme/web/issues" })
  );
  assert.equal(message, "You don't have access to this workspace");
  assert.equal(requests.length, 0);
});

test("a user without a GitHub App connection, or an account they haven't connected, is refused", { skip }, async () => {
  const ctx = ctxFor(admin.id);
  // Someone else's connection in the same workspace is not theirs to use.
  assert.match(
    await errorOf(api(ctxFor(unconnected.id), { workspace: workspace.slug, method: "GET", path: "/repos/acme/web" })),
    /You have no GitHub App connection\. Connect one in Settings → Git access/
  );
  assert.match(
    await errorOf(api(ctx, { workspace: workspace.slug, method: "GET", path: "/repos/other/web" })),
    /You have no GitHub connection for other\. Your connections: acme/
  );
  assert.match(
    await errorOf(api(ctx, { workspace: workspace.slug, method: "GET", path: "/app/installations" })),
    /private key/
  );
});

test("an admin's token covers the installation with every granted permission", { skip }, async () => {
  requests.length = 0;
  const ctx = ctxFor(admin.id);
  const listed = await api(ctx, { workspace: workspace.slug, method: "GET", path: "/installation/repositories" });
  assert.equal(listed.status, 200);
  assert.equal(listed.request, "GET /installation/repositories");
  assert.equal(listed.account, "acme");
  assert.equal(listed.workspace, workspace.slug);
  const [whole] = tokenRequests();
  assert.equal(whole.body.repositories, undefined, "the whole installation");
  // Everything granted, except workflows: the connection doesn't allow workflow changes.
  assert.deepEqual(whole.body.permissions, {
    metadata: "read",
    contents: "write",
    issues: "write",
    pull_requests: "write",
    administration: "write",
    members: "read",
  });

  // A /repos path narrows the token to that repository, in or out of the workspace.
  await api(ctx, { workspace: workspace.slug, method: "GET", path: "/repos/acme/secret/issues" });
  assert.deepEqual(tokenRequests().at(-1).body.repositories, ["secret"]);

  const call = apiCalls().at(-1);
  assert.equal(call.path, "/repos/acme/secret/issues");
  assert.match(call.headers.Authorization, /^Bearer ghs_test\d+$/);
  assert.ok(!JSON.stringify(listed).includes("ghs_test"), "the token never reaches the model");
});

test("a member's token reaches only the workspace's repositories they have access to", { skip }, async () => {
  requests.length = 0;
  const ctx = ctxFor(member.id);
  await api(ctx, { workspace: workspace.slug, method: "GET", path: "/installation/repositories" });
  const [listing] = tokenRequests();
  assert.deepEqual(listing.body.repositories, ["web"]);
  assert.equal(listing.body.permissions.members, undefined, "no organization permissions");
  assert.equal(listing.body.permissions.workflows, undefined);
  assert.equal(listing.body.permissions.administration, undefined, "no repository settings for a member");
  assert.equal(listing.body.permissions.issues, "write");

  await api(ctx, { workspace: workspace.slug, method: "GET", path: "/repos/acme/web/pulls" });
  assert.deepEqual(tokenRequests().at(-1).body.repositories, ["web"]);

  // api is the workspace's, but the member has no access to it of their own.
  for (const path of ["/repos/acme/secret/issues", "/repos/acme/docs/issues", "/repos/acme/api/issues"]) {
    const message = await errorOf(api(ctx, { workspace: workspace.slug, method: "GET", path }));
    assert.match(message, /isn't one of workspace .*'s repositories you reach through your GitHub connection for acme \(acme\/web\)/);
  }
});

test("list_github_connections says what each role reaches and with which permissions", { skip }, async () => {
  const forAdmin = await connections(ctxFor(admin.id));
  assert.equal(forAdmin.app.slug, "apex-test");
  // The admin's connection serves both of their workspaces.
  assert.deepEqual(forAdmin.workspaces.map((w) => w.workspace).sort(), [bare.slug, workspace.slug].sort());
  assert.deepEqual(forAdmin.workspaces.find((w) => w.workspace === bare.slug).connections[0].workspaceRepositories, []);
  const mine = forAdmin.workspaces.find((w) => w.workspace === workspace.slug);
  assert.equal(mine.role, "admin");
  assert.equal(mine.connections[0].account, "acme");
  assert.deepEqual(mine.connections[0].workspaceRepositories, ["acme/api", "acme/web"]);
  assert.match(mine.connections[0].reach, /every repository the installation can access/);
  assert.equal(mine.connections[0].permissions.members, "read");
  assert.equal(mine.connections[0].permissions.administration, "write");
  assert.equal(mine.connections[0].permissions.workflows, undefined);

  const forMember = await connections(ctxFor(member.id), { workspace: workspace.slug });
  assert.match(forMember.workspaces[0].connections[0].reach, /only the workspace's own repositories/);
  assert.deepEqual(forMember.workspaces[0].connections[0].workspaceRepositories, ["acme/web"]);
  assert.equal(forMember.workspaces[0].connections[0].permissions.members, undefined);
  assert.equal(forMember.workspaces[0].connections[0].permissions.administration, undefined);

  const forUnconnected = await connections(ctxFor(unconnected.id), { workspace: workspace.slug });
  assert.deepEqual(forUnconnected.workspaces, []);
  assert.match(forUnconnected.note, /You have no GitHub connection/);

  assert.equal(
    await errorOf(connections(ctxFor(outsider.id), { workspace: workspace.slug })),
    "You don't have access to this workspace"
  );
});

test("a destructive call waits for the user's own confirmation, and goes through once", { skip }, async () => {
  const session = await directorSession(admin.id, workspace.id);
  await say(session, "user", "Delete the old branch in acme/web");
  const request = { workspace: workspace.slug, method: "DELETE", path: "/repos/acme/web/git/refs/heads/old" };
  requests.length = 0;

  // Asked: nothing reaches GitHub's API, and the answer has a code.
  const asked = await api(ctxFor(admin.id, session), request);
  assert.equal(asked.confirmationRequired, true);
  assert.match(asked.code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(asked.action, "DELETE /repos/acme/web/git/refs/heads/old");
  assert.match(asked.reason, /deletes/);
  assert.match(asked.instructions, new RegExp(`confirm ${asked.code}`));
  assert.equal(apiCalls().length, 0);
  // Asking again for the same request gives the same code.
  assert.equal((await api(ctxFor(admin.id, session), request)).code, asked.code);

  const confirmed = { ...request, confirmation: asked.code };
  // The model can't confirm by itself: the user hasn't answered.
  await say(session, "assistant", `Reply "confirm ${asked.code}" to delete it.`);
  assert.match(await errorOf(api(ctxFor(admin.id, session), confirmed)), /hasn't answered yet/);

  // Anything but the confirmation leaves it undone.
  await say(session, "user", `don't confirm ${asked.code}`);
  assert.match(await errorOf(api(ctxFor(admin.id, session), confirmed)), /doesn't confirm/);

  await say(session, "user", `confirm ${asked.code.toLowerCase()}`);
  // The code is for that exact request.
  assert.match(
    await errorOf(
      api(ctxFor(admin.id, session), { ...confirmed, path: "/repos/acme/web/git/refs/heads/main" })
    ),
    /is for another request: DELETE \/repos\/acme\/web\/git\/refs\/heads\/old/
  );
  // Another session of the same user can't use it either.
  const other = await directorSession(admin.id, workspace.id);
  assert.match(await errorOf(api(ctxFor(admin.id, other), confirmed)), /No confirmation/);
  assert.equal(apiCalls().length, 0);

  const done = await api(ctxFor(admin.id, session), confirmed);
  assert.equal(done.status, 204);
  assert.deepEqual(
    apiCalls().map((c) => `${c.method} ${c.path}`),
    ["DELETE /repos/acme/web/git/refs/heads/old"]
  );

  // Once.
  assert.match(await errorOf(api(ctxFor(admin.id, session), confirmed)), /already used/);
  assert.equal(apiCalls().length, 1);
  const [row] = await sql`select used_at, used_by_run_id from tool_confirmations where session_id = ${session}`;
  assert.ok(row.used_at);
  assert.match(row.used_by_run_id, /^run-/);
});

test("Automatic approval lets a destructive call through without a confirmation", { skip }, async () => {
  const session = await directorSession(admin.id, workspace.id);
  await sql`update sessions set autonomy = 'automatic' where id = ${session}`;
  await say(session, "user", "Delete the old branch in acme/web");
  requests.length = 0;
  const done = await api(ctxFor(admin.id, session), {
    workspace: workspace.slug,
    method: "DELETE",
    path: "/repos/acme/web/git/refs/heads/old",
  });
  assert.equal(done.status, 204);
  assert.equal(done.confirmationRequired, undefined);
  assert.equal(done.approval, "automatic");
  assert.deepEqual(
    apiCalls().map((c) => `${c.method} ${c.path}`),
    ["DELETE /repos/acme/web/git/refs/heads/old"]
  );
  assert.equal((await sql`select 1 from tool_confirmations where session_id = ${session}`).length, 0);
});

test("an expired confirmation can't be used", { skip }, async () => {
  const session = await directorSession(admin.id, workspace.id);
  await say(session, "user", "Merge PR 3");
  const request = {
    workspace: workspace.slug,
    method: "PUT",
    path: "/repos/acme/web/pulls/3/merge",
    body: { merge_method: "squash" },
  };
  const asked = await api(ctxFor(admin.id, session), request);
  assert.match(asked.reason, /merges a pull request/);
  assert.match(asked.details, /"merge_method": "squash"/);
  await say(session, "user", `confirm ${asked.code}`);
  await sql`update tool_confirmations set expires_at = now() - 60000 where session_id = ${session}`;
  requests.length = 0;
  assert.match(await errorOf(api(ctxFor(admin.id, session), { ...request, confirmation: asked.code })), /expired/);
  assert.equal(apiCalls().length, 0);
});

test("ordinary writes go straight through", { skip }, async () => {
  requests.length = 0;
  const opened = await api(ctxFor(member.id), {
    workspace: workspace.slug,
    method: "POST",
    path: "/repos/acme/web/issues",
    body: { title: "Flaky test" },
  });
  assert.equal(opened.status, 200);
  assert.equal(opened.confirmationRequired, undefined);
  const [call] = apiCalls();
  assert.equal(call.method, "POST");
  assert.deepEqual(call.body, { title: "Flaky test" });
  // A GET with a body is a mistake worth saying.
  assert.match(
    await errorOf(
      api(ctxFor(member.id), { workspace: workspace.slug, method: "GET", path: "/repos/acme/web/issues", body: { state: "open" } })
    ),
    /A GET has no body/
  );
});

test("a 403 from GitHub points at the app's permissions and the installation's approval", { skip }, async () => {
  const session = await directorSession(admin.id, workspace.id);
  await sql`update sessions set autonomy = 'automatic' where id = ${session}`;
  await say(session, "user", "Turn on delete branch on merge for acme/web");
  requests.length = 0;
  const refused = await api(ctxFor(admin.id, session), {
    workspace: workspace.slug,
    method: "PATCH",
    path: "/repos/acme/web",
    body: { delete_branch_on_merge: true },
  });
  assert.equal(refused.status, 403);
  assert.match(refused.note, /hasn't granted the permission this call needs/);
  assert.match(refused.note, /settings\/apps\/apex-test/);
  assert.match(refused.note, /settings\/installations\//);
});

test("a confirmation fits the 4,000 characters of a tool output the chat keeps", { skip }, async () => {
  const session = await directorSession(admin.id, workspace.id);
  await say(session, "user", "Protect main");
  const contexts = Array.from({ length: 400 }, (_, i) => `ci/"check" ${i}\n`);
  const asked = await githubTools.githubApi(
    ctxFor(admin.id, session),
    {
      workspace: workspace.slug,
      method: "PUT",
      path: `/repos/acme/web/branches/${"long-".repeat(300)}main/protection`,
      body: { required_status_checks: { strict: true, contexts } },
    },
    dbModule.db()
  );
  assert.ok(asked.length < 4_000, `${asked.length} characters`);
  const parsed = JSON.parse(asked);
  assert.equal(parsed.confirmationRequired, true);
  assert.match(parsed.action, /…$/);
  assert.match(parsed.details, /…$/);
});
