import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Run against the test server (`npm run dev:test`, test database migrated with
// `npm run db:test`):
//   APEX_TEST_URL=http://localhost:3001 npm run test:auth -w app
const { baseUrl } = await startTestServer();

test("accounts, workspace access and per-user sessions", { timeout: 120_000 }, async (t) => {
  const userIds = [];
  const workspaceIds = [];
  const PASSWORD = "test-password-123";
  const NEW_PASSWORD = "test-password-456";

  async function signUp(name, invite) {
    const email = `auth-${randomUUID()}@example.com`;
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD, name, ...(invite ? { invite } : {}) }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const cookie = (response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie")).split(";")[0];
    const { user } = JSON.parse(text);
    userIds.push(user.id);
    return { email, userId: user.id, cookie };
  }

  async function api(path, { cookie, workspace, method = "GET", body, status = 200 } = {}) {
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

  /** A page request, redirects left for the caller to check. */
  async function openPage(path, cookie, status = 200) {
    const response = await fetch(new URL(path, baseUrl), {
      headers: cookie ? { Cookie: cookie } : {},
      redirect: "manual",
    });
    const where = response.headers.get("location");
    assert.equal(response.status, status, `GET ${path} → ${where ?? "(no redirect)"}`);
    return { response, pathname: where ? new URL(where, baseUrl).pathname : null };
  }

  try {
    await t.test("unauthenticated API requests are refused", async () => {
      const response = await fetch(new URL("/api/workspaces/some-workspace/sessions", baseUrl));
      assert.equal(response.status, 401);
      const workspaces = await fetch(new URL("/api/workspaces", baseUrl));
      assert.equal(workspaces.status, 401);
    });

    const alice = await signUp("Alice");
    let workspaceId;
    let workspaceSlug;
    let sessionId;
    let accountAdmin;

    await t.test("a new account has no workspace, and workspace routes need one named", async () => {
      const { data } = await api("/workspaces", { cookie: alice.cookie });
      assert.deepEqual(data.workspaces, []);
      // No "current" workspace is reported or stored.
      assert.equal("activeWorkspaceId" in data, false);
      // The old unscoped routes are gone; an unknown workspace is a 404.
      const rooted = await fetch(new URL("/api/sessions", baseUrl), {
        headers: { Cookie: alice.cookie },
      });
      assert.equal(rooted.status, 404);
      const unknown = await api("/sessions", { cookie: alice.cookie, workspace: "no-such-workspace", status: 404 });
      assert.equal(unknown.data.error, "Workspace not found");
    });

    await t.test("a new account lands on the dashboard and can create its first workspace there", async () => {
      // The dashboard renders without a workspace and offers to create one.
      const dashboard = await openPage("/", alice.cookie);
      assert.match(await dashboard.response.text(), /Create workspace/);
      // The welcome setup asks for a model secret, the director's runtime and
      // model, and git access; it no longer asks for a workspace.
      const welcome = await openPage("/onboarding", alice.cookie);
      const welcomeHtml = await welcome.response.text();
      assert.match(welcomeHtml, /Configure a model secret/);
      assert.match(welcomeHtml, /Runtimes and model/);
      assert.match(welcomeHtml, /Give git access/);
      assert.doesNotMatch(welcomeHtml, /Create your workspace/);
      assert.doesNotMatch(welcomeHtml, /Workspace name/);
    });

    await t.test("account settings name no workspace; the old workspace URLs redirect to them", async () => {
      // Signed out, the page guard sends visitors to the login form.
      assert.equal((await openPage("/settings/account", null, 307)).pathname, "/login");
      // Signed in, account settings open before the account has a workspace at all.
      const { response } = await openPage("/settings/account", alice.cookie);
      assert.match(await response.text(), /Manage your profile, password, and connected accounts/);
      // Server settings live beside them, and only a server admin opens them:
      // anyone else lands on their account settings. (On a fresh database the
      // oldest account — Alice here — is the server admin, so the check uses a
      // newer one.)
      const member = await signUp("Not a server admin (settings)");
      assert.equal(
        (await openPage("/settings/registration", member.cookie, 307)).pathname,
        "/settings/account"
      );
      assert.equal(
        (await openPage("/settings/workers", member.cookie, 307)).pathname,
        "/settings/account"
      );
      // Links made while account and server settings lived under the workspace
      // still open them.
      assert.equal((await openPage("/some-workspace/settings/account", alice.cookie, 307)).pathname, "/settings/account");
      assert.equal((await openPage("/some-workspace/settings/registration", alice.cookie, 307)).pathname, "/settings/registration");
      assert.equal((await openPage("/some-workspace/settings/github-app", alice.cookie, 307)).pathname, "/settings/github-app");
      assert.equal((await openPage("/some-workspace/settings/workers", alice.cookie, 307)).pathname, "/settings/workers");
      // The settings root opens the first section.
      assert.equal((await openPage("/settings", alice.cookie, 307)).pathname, "/settings/account");
    });

    await t.test("a new account creates its first workspace and its admin membership", async () => {
      const { data } = await api("/workspaces", {
        cookie: alice.cookie,
        method: "POST",
        body: { name: `Auth test ${randomUUID()}` },
        status: 201,
      });
      workspaceId = data.workspace.id;
      workspaceSlug = data.workspace.slug;
      workspaceIds.push(workspaceId);
      assert.equal(data.workspace.role, "admin");
      assert.match(workspaceSlug, /^auth-test-[0-9a-f-]+$/);
      const role = await sql`select role from workspace_members where workspace_id = ${workspaceId} and user_id = ${alice.userId}`;
      assert.equal(role[0].role, "admin");

      const session = await api("/sessions", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "POST",
        body: { title: "Alice's chat" },
        status: 201,
      });
      sessionId = session.data.session.id;
      assert.equal((await api("/sessions", { cookie: alice.cookie, workspace: workspaceSlug })).data.sessions.length, 1);
      // The workspace's id resolves too: old links and scripts keep working.
      assert.equal((await api("/sessions", { cookie: alice.cookie, workspace: workspaceId })).data.sessions.length, 1);
    });

    await t.test("a second user in the workspace sees workspace tasks but not another user's sessions", async () => {
      const bob = await signUp("Bob");
      await sql`insert into workspace_members (workspace_id, user_id, role) values (${workspaceId}, ${bob.userId}, 'member')`;

      const workspaces = await api("/workspaces", { cookie: bob.cookie });
      assert.equal(workspaces.data.workspaces.length, 1);
      assert.equal(workspaces.data.workspaces[0].slug, workspaceSlug);
      assert.equal(workspaces.data.workspaces[0].role, "member");
      await api("/tasks", { cookie: bob.cookie, workspace: workspaceSlug });
      assert.deepEqual((await api("/sessions", { cookie: bob.cookie, workspace: workspaceSlug })).data.sessions, []);
      assert.equal((await api("/members", { cookie: bob.cookie, workspace: workspaceSlug })).data.members.length, 2);
      await api("/users?query=Alice", { cookie: bob.cookie, workspace: workspaceSlug, status: 403 });
      // Agents are each member's own (docs/user-ownership.md §3): a member
      // creates theirs (an empty body only fails validation) and sees none of
      // Alice's.
      await api("/agents", { cookie: bob.cookie, workspace: workspaceSlug, method: "POST", body: {}, status: 400 });
      assert.deepEqual((await api("/agents", { cookie: bob.cookie, workspace: workspaceSlug })).data.agents, []);

      await sql`insert into inbox_items (workspace_id, user_id, kind, title, sender)
        values (${workspaceId}, ${alice.userId}, 'done', 'Only for Alice', 'Agent')`;
      const aliceInbox = await api("/inbox", { cookie: alice.cookie, workspace: workspaceSlug });
      assert.equal(aliceInbox.data.items.length, 1);
      const aliceItemId = aliceInbox.data.items[0].id;
      assert.deepEqual((await api("/inbox", { cookie: bob.cookie, workspace: workspaceSlug })).data.items, []);
      assert.deepEqual(
        (await api("/inbox?archived=true", { cookie: alice.cookie, workspace: workspaceSlug })).data.items,
        []
      );

      // Archiving the whole inbox is per-user too: it takes Alice's one item
      // and reports the count, while Bob, who has none, archives nothing.
      const archived = await api("/inbox", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "PATCH",
        body: { action: "archive-all" },
      });
      assert.equal(archived.data.archived, 1);
      assert.deepEqual((await api("/inbox", { cookie: alice.cookie, workspace: workspaceSlug })).data.items, []);
      assert.equal(
        (
          await api("/inbox", {
            cookie: bob.cookie,
            workspace: workspaceSlug,
            method: "PATCH",
            body: { action: "archive-all" },
          })
        ).data.archived,
        0
      );

      // The archived view keeps the item, for Alice only, with the time it was
      // archived; Bob cannot restore someone else's item by its id.
      const aliceArchived = await api("/inbox?archived=true", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
      });
      assert.equal(aliceArchived.data.items.length, 1);
      assert.equal(aliceArchived.data.items[0].id, aliceItemId);
      assert.equal(aliceArchived.data.items[0].unread, false);
      assert.ok(aliceArchived.data.items[0].archivedAt);
      assert.deepEqual(
        (await api("/inbox?archived=true", { cookie: bob.cookie, workspace: workspaceSlug })).data.items,
        []
      );
      await api(`/inbox/${aliceItemId}/restore`, {
        cookie: bob.cookie,
        workspace: workspaceSlug,
        method: "POST",
        status: 404,
      });
      await api(`/inbox/${aliceItemId}/restore`, {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "POST",
        status: 204,
      });
      assert.equal((await api("/inbox", { cookie: alice.cookie, workspace: workspaceSlug })).data.items.length, 1);
      assert.deepEqual(
        (await api("/inbox?archived=true", { cookie: alice.cookie, workspace: workspaceSlug })).data.items,
        []
      );

      // The account-wide inbox reads and restores the same archived items.
      await api("/inbox", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "PATCH",
        body: { action: "archive-all" },
      });
      const accountArchived = await api("/inbox?archived=true", { cookie: alice.cookie });
      const accountItem = accountArchived.data.items.find((item) => item.id === aliceItemId);
      assert.ok(accountItem, "the archived item is in the all-inbox list");
      assert.equal(accountItem.workspace.slug, workspaceSlug);
      assert.deepEqual((await api("/inbox?archived=true", { cookie: bob.cookie })).data.items, []);
      await api(`/inbox/${aliceItemId}/restore`, {
        cookie: bob.cookie,
        method: "POST",
        status: 404,
      });
      await api(`/inbox/${aliceItemId}/restore`, {
        cookie: alice.cookie,
        method: "POST",
        status: 204,
      });
      assert.equal((await api("/inbox", { cookie: alice.cookie, workspace: workspaceSlug })).data.items.length, 1);
      assert.deepEqual((await api("/inbox?archived=true", { cookie: alice.cookie })).data.items, []);

      // An action the route doesn't know is refused instead of ignored.
      await api("/inbox", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "PATCH",
        body: { action: "delete-all" },
        status: 400,
      });
      await api(`/sessions/${sessionId}`, { cookie: bob.cookie, workspace: workspaceSlug, status: 404 });
      await api("", {
        cookie: bob.cookie,
        workspace: workspaceSlug,
        method: "PATCH",
        body: { name: "Not allowed" },
        status: 403,
      });
    });

    await t.test("admins search accounts and add them to the workspace", async () => {
      const carol = await signUp("Carol Searchable");
      const dave = await signUp("Dave");
      const plain = await signUp("Plain member");
      await sql`
        insert into workspace_members (workspace_id, user_id, role)
        values (${workspaceId}, ${plain.userId}, 'member')
      `;

      // Searching the server's accounts and adding someone are admin-only.
      await api("/users?query=Carol", { cookie: plain.cookie, workspace: workspaceSlug, status: 403 });
      await api("/members", {
        cookie: plain.cookie,
        workspace: workspaceSlug,
        method: "POST",
        body: { userId: carol.userId, role: "member" },
        status: 403,
      });

      // Search matches names and emails, case-insensitively, and leaves out
      // everyone who is already a member. No account details beyond the
      // public profile are returned.
      const byName = await api("/users?query=carol", { cookie: alice.cookie, workspace: workspaceSlug });
      assert.ok(byName.data.users.some((user) => user.id === carol.userId));
      assert.ok(!byName.data.users.some((user) => user.id === alice.userId));
      const byEmail = await api(`/users?query=${encodeURIComponent(carol.email)}`, {
        cookie: alice.cookie,
        workspace: workspaceSlug,
      });
      assert.deepEqual(byEmail.data.users.map((user) => user.id), [carol.userId]);
      assert.deepEqual(Object.keys(byEmail.data.users[0]).sort(), ["avatarUrl", "email", "id", "name"]);
      // LIKE wildcards are matched literally, and an empty query dumps nobody.
      assert.deepEqual(
        (await api(`/users?query=${encodeURIComponent("%")}`, { cookie: alice.cookie, workspace: workspaceSlug })).data.users,
        []
      );
      assert.deepEqual(
        (await api("/users?query=", { cookie: alice.cookie, workspace: workspaceSlug })).data.users,
        []
      );

      // Adding needs a real account and a valid role.
      for (const [body, status] of [
        [{}, 400],
        [{ userId: "not-a-uuid" }, 400],
        [{ userId: randomUUID() }, 404],
        [{ userId: carol.userId, role: "owner" }, 400],
      ]) {
        await api("/members", {
          cookie: alice.cookie,
          workspace: workspaceSlug,
          method: "POST",
          body,
          status,
        });
      }

      const added = await api("/members", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "POST",
        body: { userId: carol.userId, role: "member" },
        status: 201,
      });
      assert.equal(added.data.member.userId, carol.userId);
      assert.equal(added.data.member.role, "member");
      assert.equal(added.data.member.email, carol.email);
      assert.equal((await api("/sessions", { cookie: carol.cookie, workspace: workspaceSlug })).data.sessions.length, 0);
      assert.deepEqual(
        (await api("/workspaces", { cookie: carol.cookie })).data.workspaces.map((item) => item.slug),
        [workspaceSlug]
      );
      // Carol still can't manage members, adding her again is refused, and she
      // no longer shows up as someone to add.
      await api("/members", {
        cookie: carol.cookie,
        workspace: workspaceSlug,
        method: "POST",
        body: { userId: dave.userId },
        status: 403,
      });
      await api("/members", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "POST",
        body: { userId: carol.userId },
        status: 409,
      });
      assert.ok(
        !(await api("/users?query=carol", { cookie: alice.cookie, workspace: workspaceSlug })).data.users.some(
          (user) => user.id === carol.userId
        )
      );
      assert.deepEqual((await api("/workspaces", { cookie: dave.cookie })).data.workspaces, []);

      // The last admin can't be demoted or removed.
      await api(`/members/${alice.userId}`, {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "PATCH",
        body: { role: "member" },
        status: 409,
      });
      await api(`/members/${alice.userId}`, {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "DELETE",
        status: 409,
      });

      // An account can be added as admin directly.
      const addedAdmin = await api("/members", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "POST",
        body: { userId: dave.userId, role: "admin" },
        status: 201,
      });
      assert.equal(addedAdmin.data.member.role, "admin");

      // With another admin, roles can change; a demoted admin loses settings.
      const promoted = await api(`/members/${carol.userId}`, {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "PATCH",
        body: { role: "admin" },
      });
      assert.equal(promoted.data.member.role, "admin");
      const demoted = await api(`/members/${alice.userId}`, {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "PATCH",
        body: { role: "member" },
      });
      assert.equal(demoted.data.member.role, "member");
      await api("", {
        cookie: alice.cookie,
        workspace: workspaceSlug,
        method: "PATCH",
        body: { description: "Not allowed" },
        status: 403,
      });

      // Workspace invite links are gone: neither the link routes nor the
      // accept route exist any more.
      const oldInvites = await fetch(new URL(`/api/workspaces/${workspaceSlug}/invites`, baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: alice.cookie },
        body: "{}",
      });
      assert.equal(oldInvites.status, 404);
      const oldAccept = await fetch(new URL(`/api/invites/${randomUUID()}`, baseUrl), {
        method: "POST",
        headers: { Cookie: dave.cookie },
      });
      assert.equal(oldAccept.status, 404);
    });

    await t.test("server admins see every account, and other members can't", async () => {
      accountAdmin = await signUp("Server users admin");
      // The role lives in the database; make this suite's admin the only one
      // so the last-admin checks below are deterministic.
      await sql`update users set server_admin = false`;
      await sql`update users set server_admin = true where id = ${accountAdmin.userId}`;
      const member = await signUp("Server users member");

      const listed = await api("/users", { cookie: accountAdmin.cookie });
      const adminRow = listed.data.users.find((user) => user.id === accountAdmin.userId);
      assert.equal(adminRow.serverAdmin, true);
      assert.equal(adminRow.email, accountAdmin.email);
      assert.equal(adminRow.workspaceCount, 0);
      assert.equal(typeof adminRow.createdAt, "string");
      // Everyone else is listed too, without the role.
      assert.ok(listed.data.users.some((user) => user.id === alice.userId));
      assert.ok(!listed.data.users.some((user) => user.id === member.userId && user.serverAdmin));

      await api("/users", { cookie: member.cookie, status: 403 });
      await api(`/users/${accountAdmin.userId}`, {
        cookie: member.cookie,
        method: "PATCH",
        body: { serverAdmin: false },
        status: 403,
      });
      await api(`/users/${accountAdmin.userId}`, {
        cookie: member.cookie,
        method: "DELETE",
        status: 403,
      });
    });

    await t.test("a server admin can share the role, but the last admin can't lose it", async () => {
      const member = await signUp("Server users promoted");
      const asAdmin = (path, options = {}) => api(path, { cookie: accountAdmin.cookie, ...options });

      // Sole admin: stepping down would leave the server unmanaged.
      await asAdmin(`/users/${accountAdmin.userId}`, {
        method: "PATCH",
        body: { serverAdmin: false },
        status: 409,
      });
      // The change takes effect for the other account's next request.
      const promoted = await asAdmin(`/users/${member.userId}`, {
        method: "PATCH",
        body: { serverAdmin: true },
      });
      assert.equal(promoted.data.user.serverAdmin, true);
      assert.equal((await api("/auth/me", { cookie: member.cookie })).data.user.serverAdmin, true);
      await api("/users", { cookie: member.cookie });

      // With another admin left, the first one may step down.
      const demoted = await asAdmin(`/users/${accountAdmin.userId}`, {
        method: "PATCH",
        body: { serverAdmin: false },
      });
      assert.equal(demoted.data.user.serverAdmin, false);
      assert.equal((await api("/auth/me", { cookie: accountAdmin.cookie })).data.user.serverAdmin, false);
      await api("/users", { cookie: accountAdmin.cookie, status: 403 });
      // ... and the remaining admin can give it back.
      const restored = await api(`/users/${accountAdmin.userId}`, {
        cookie: member.cookie,
        method: "PATCH",
        body: { serverAdmin: true },
      });
      assert.equal(restored.data.user.serverAdmin, true);

      await asAdmin(`/users/${member.userId}`, {
        method: "PATCH",
        body: { serverAdmin: "yes" },
        status: 400,
      });
      await asAdmin(`/users/${randomUUID()}`, {
        method: "PATCH",
        body: { serverAdmin: true },
        status: 404,
      });
      await asAdmin(`/users/${member.userId}`, {
        method: "PATCH",
        body: { serverAdmin: false },
      });
    });

    await t.test("deleting an account closes it and its sessions", async () => {
      const gone = await signUp("Delete me");
      // Nobody deletes their own account: another admin has to do it.
      await api(`/users/${accountAdmin.userId}`, {
        cookie: accountAdmin.cookie,
        method: "DELETE",
        status: 409,
      });

      const deleted = await api(`/users/${gone.userId}`, {
        cookie: accountAdmin.cookie,
        method: "DELETE",
      });
      assert.deepEqual(deleted.data.deletedWorkspaces, []);
      assert.deepEqual(deleted.data.promotedAdmins, []);
      assert.ok(
        !(await api("/users", { cookie: accountAdmin.cookie })).data.users.some(
          (user) => user.id === gone.userId
        )
      );
      await api("/auth/me", { cookie: gone.cookie, status: 401 });
      await api(`/users/${gone.userId}`, {
        cookie: accountAdmin.cookie,
        method: "DELETE",
        status: 404,
      });
    });

    await t.test("deleting an account hands its workspace on or deletes it", async () => {
      // A workspace whose only member goes away has nobody left to open it.
      const owner = await signUp("Workspace owner");
      const owned = await api("/workspaces", {
        cookie: owner.cookie,
        method: "POST",
        body: { name: `Owner only ${randomUUID()}` },
        status: 201,
      });
      workspaceIds.push(owned.data.workspace.id);
      const deleted = await api(`/users/${owner.userId}`, {
        cookie: accountAdmin.cookie,
        method: "DELETE",
      });
      assert.deepEqual(deleted.data.deletedWorkspaces, [owned.data.workspace.name]);
      const [workspace] = await sql`select id from workspaces where id = ${owned.data.workspace.id}`;
      assert.equal(workspace, undefined);

      // A shared workspace gets its longest-standing remaining member as admin.
      const departing = await signUp("Departing admin");
      const heir = await signUp("Next admin");
      const shared = await api("/workspaces", {
        cookie: departing.cookie,
        method: "POST",
        body: { name: `Shared ${randomUUID()}` },
        status: 201,
      });
      workspaceIds.push(shared.data.workspace.id);
      await sql`
        insert into workspace_members (workspace_id, user_id, role)
        values (${shared.data.workspace.id}, ${heir.userId}, 'member')
      `;
      const handed = await api(`/users/${departing.userId}`, {
        cookie: accountAdmin.cookie,
        method: "DELETE",
      });
      assert.deepEqual(handed.data.deletedWorkspaces, []);
      assert.deepEqual(handed.data.promotedAdmins, [
        { workspace: shared.data.workspace.name, user: "Next admin" },
      ]);
      const [membership] = await sql`
        select role from workspace_members
        where workspace_id = ${shared.data.workspace.id} and user_id = ${heir.userId}
      `;
      assert.equal(membership.role, "admin");
      assert.equal((await api("/workspaces", { cookie: heir.cookie })).data.workspaces[0].role, "admin");
    });

    await t.test("server admins create registration invite links for a closed server", async () => {
      // Server admins are the accounts with users.server_admin.
      const admin = await signUp("Server admin");
      await sql`update users set server_admin = true where id = ${admin.userId}`;
      const member = await signUp("Not a server admin");
      const asAdmin = (path, options = {}) => api(path, { cookie: admin.cookie, ...options });

      // The links invite people to the whole server: only server admins see or
      // create them.
      await api("/registration/invites", { cookie: member.cookie, status: 403 });
      await api("/registration/invites", {
        cookie: member.cookie,
        method: "POST",
        body: {},
        status: 403,
      });

      const before = await asAdmin("/registration/invites");
      assert.equal(before.data.registrationOpen, true, "the test server runs with sign-up open");

      const created = await asAdmin("/registration/invites", { method: "POST", body: {}, status: 201 });
      assert.ok(created.data.token);
      assert.equal(created.data.invite.createdBy.email, admin.email);
      assert.ok(new Date(created.data.invite.expiresAt) > new Date());

      const listed = await asAdmin("/registration/invites");
      assert.equal(listed.data.invites.length, before.data.invites.length + 1);
      assert.ok(listed.data.invites.some((invite) => invite.id === created.data.invite.id));

      // Server settings: a server admin opens the page where it now lives.
      await openPage("/settings/registration", admin.cookie);
      await openPage("/settings/workers", admin.cookie);
      // The workers list is the server's, not a workspace's: members can't read it.
      await asAdmin("/workers");
      await api("/workers", { cookie: member.cookie, status: 403 });

      // One to 30 days.
      await asAdmin("/registration/invites", {
        method: "POST",
        body: { expiresInDays: 0 },
        status: 400,
      });
      await asAdmin("/registration/invites", {
        method: "POST",
        body: { expiresInDays: 31 },
        status: 400,
      });
      // Members can't revoke a link either.
      await api(`/registration/invites/${created.data.invite.id}`, {
        cookie: member.cookie,
        method: "DELETE",
        status: 403,
      });

      // Only the token's hash is stored: a database leak doesn't leak the link.
      const [stored] = await sql`
        select token_hash from registration_invites where id = ${created.data.invite.id}
      `;
      assert.match(stored.token_hash, /^[0-9a-f]{64}$/);
      assert.notEqual(stored.token_hash, created.data.token);

      // The link lands on the "create an account" screen.
      const page = await fetch(new URL(`/invite/${created.data.token}`, baseUrl));
      assert.equal(page.status, 200);
      assert.match(await page.text(), /invited you to create an account/);

      // A registration invite works once: the account it lets in uses it up,
      // it drops off the active list and the page stops offering it.
      await signUp("Invited", created.data.token);
      const afterUse = await asAdmin("/registration/invites");
      assert.equal(afterUse.data.invites.length, before.data.invites.length);
      assert.ok(!afterUse.data.invites.some((invite) => invite.id === created.data.invite.id));
      const used = await fetch(new URL(`/invite/${created.data.token}`, baseUrl));
      assert.match(await used.text(), /Invite link unavailable/);
      // A used link is no longer active, so it can't be revoked either.
      await asAdmin(`/registration/invites/${created.data.invite.id}`, {
        method: "DELETE",
        status: 404,
      });

      // A live link is revoked as before, and stops working immediately.
      const revocable = await asAdmin("/registration/invites", {
        method: "POST",
        body: {},
        status: 201,
      });
      await asAdmin(`/registration/invites/${revocable.data.invite.id}`, {
        method: "DELETE",
        status: 204,
      });
      const after = await asAdmin("/registration/invites");
      assert.equal(after.data.invites.length, before.data.invites.length);
      const revoked = await fetch(new URL(`/invite/${revocable.data.token}`, baseUrl));
      assert.match(await revoked.text(), /Invite link unavailable/);
      // Revoking twice is a 404, not a silent success.
      await asAdmin(`/registration/invites/${revocable.data.invite.id}`, {
        method: "DELETE",
        status: 404,
      });
    });

    await t.test("password change verifies the current password and revokes old logins", async () => {
      await api("/auth/password", {
        cookie: alice.cookie,
        method: "POST",
        body: { currentPassword: "wrong", newPassword: NEW_PASSWORD },
        status: 400,
      });
      await api("/auth/password", {
        cookie: alice.cookie,
        method: "POST",
        body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      });
      await api("/auth/login", { method: "POST", body: { email: alice.email, password: PASSWORD }, status: 401 });
      const login = await api("/auth/login", {
        method: "POST",
        body: { email: alice.email, password: NEW_PASSWORD },
      });
      assert.equal(login.data.hasWorkspace, true);
    });

    await t.test("sign out revokes the session cookie", async () => {
      const bob = await signUp("Bob 2");
      await api("/auth/logout", { cookie: bob.cookie, method: "POST", status: 204 });
      await api("/auth/me", { cookie: bob.cookie, status: 401 });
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
      await sql`delete from registration_invites where created_by = ${id}`;
      await sql`delete from users where id = ${id}`;
    }
  }
});
