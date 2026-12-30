// Director platform tools: the role/level boundary
// in the registry and the access checks every handler performs for the
// signed-in user. The database parts are skipped when the test database can't
// be reached; the registry tests run everywhere.
//
// is removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

/** Every director tool name in `@apex/protocol/tools`. */
const DIRECTOR_TOOLS = [
  "list_workspaces",
  "get_workspace",
  "create_workspace",
  "update_workspace",
  "list_workspace_members",
  "list_organizations",
  "list_organization_members",
  "search_organization_users",
  "add_organization_member",
  "update_organization_member",
  "remove_organization_member",
  "list_workspace_repositories",
  "add_workspace_repository",
  "update_workspace_repository",
  "delete_workspace_repository",
  "list_model_secrets",
  "delete_model_secret",
  "list_workspace_agents",
  "create_workspace_agent",
  "update_workspace_agent",
  "delete_workspace_agent",
  "list_workspace_sessions",
  "read_session",
  "start_manager_session",
  "send_manager_message",
  "retry_session_run",
  "list_workspace_tasks",
  "get_workspace_task",
  "create_workspace_task",
  "update_workspace_task",
  "comment_on_workspace_task",
  "delete_workspace_task",
  "list_escalations",
  "resolve_escalation",
  "notify_user",
  "get_platform_overview",
  "list_run_issues",
];

/** The director's GitHub tools, in platform-tools/github.ts. */
const DIRECTOR_GITHUB_TOOLS = ["list_github_connections", "github_api"];

/** The director's read-only knowledge tools are shared with workspace agents. */
const DIRECTOR_SHARED_TOOLS = ["search_knowledge", "read_knowledge"];

/** The workspace tools from before directors existed, exactly. */
const MANAGER_TOOLS = [
  "list_tasks",
  "get_task",
  "update_task",
  "comment_on_task",
  "search_sessions",
  "get_session",
  "list_agents",
  "list_workers",
  "spawn_subagents",
  "list_subagents",
  "get_subagent",
  "cancel_subagent",
  "retry_subagent",
  "list_repositories",
  "list_merges",
  "claim_merge",
  "finish_merge",
  "release_merge",
  "search_knowledge",
  "read_knowledge",
  "create_knowledge_article",
  "update_knowledge_article",
  "delete_knowledge_article",
];
const WORKER_TOOLS = [
  "list_tasks",
  "get_task",
  "update_task",
  "comment_on_task",
  "search_sessions",
  "get_session",
  "list_repositories",
  "list_merges",
  "claim_merge",
  "finish_merge",
  "release_merge",
  "search_knowledge",
  "read_knowledge",
];

const registry = await import("../src/server/platform-tools/registry.ts");
const { directorTools } = await import("../src/server/platform-tools/director.ts");
const { ToolError } = await import("../src/server/platform-tools/types.ts");

/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
const userIds = [];
const workspaceIds = [];
const organizationIds = [];
let userA;
let userB;
let workspaceA;
let workspaceB;
/** userB's chat in workspace A, which userA (its admin) still may not read. */
let otherChat;

const names = (role) => registry.toolSpecsFor(role).map((spec) => spec.name).sort();
const ctxFor = (userId, workspace) => {
  const sessionId = randomUUID();
  const agent = { id: randomUUID(), name: "Director" };
  return {
    run: {},
    sessionId,
    userId,
    workspaceId: workspace.id,
    workspaceSlug: workspace.slug,
    role: "director",
    agent,
    actor: { kind: "agent", agent, runId: "run-test", sessionId },
    subagent: null,
  };
};
/** Calls a tool the way a run does: inside a transaction, unless the registry says otherwise. */
const call = (tool, ctx, input) => callTool(tool.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), ctx, input);
async function callTool(name, ctx, input) {
  const { ownTransactions, remote, handler } = registry.toolFor(name, "director");
  if (ownTransactions || remote) return handler(ctx, input, dbModule.db());
  return dbModule.db().transaction((tx) => handler(ctx, input, tx));
}

/** The message of the ToolError `fn` rejects with. */
async function errorOf(fn) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof ToolError, `expected a ToolError, got ${err}`);
    return err.message;
  }
  assert.fail("expected a ToolError");
}

/** A workspace, in an organization of its own when it has `members` ([user, role]). */
async function workspace(name, members = []) {
  let organizationId = null;
  if (members.length) {
    const [organization] = await sql`
      insert into organizations (name) values (${`${name} org`}) returning id`;
    organizationId = organization.id;
    organizationIds.push(organizationId);
  }
  const [row] = await sql`
    insert into workspaces (name, slug, organization_id)
    values (${name}, ${`director-${randomUUID().slice(0, 8)}`}, ${organizationId})
    returning id, slug, name, organization_id`;
  workspaceIds.push(row.id);
  for (const [person, role] of members) {
    await sql`insert into organization_members (organization_id, user_id, role)
      values (${organizationId}, ${person.id}, ${role})`;
    await sql`insert into workspace_members (workspace_id, user_id, role)
      values (${row.id}, ${person.id}, ${role})`;
  }
  return row;
}

async function user(name) {
  const [row] = await sql`
    insert into users (email, name)
    values (${`director-${randomUUID()}@example.com`}, ${name})
    returning id, name, email`;
  userIds.push(row.id);
  return row;
}

/** A new account that is a member of `workspace`: someone tasks can be assigned to. */
async function member(name, workspace) {
  const row = await user(name);
  await sql`
    insert into workspace_members (workspace_id, user_id, role)
    values (${workspace.id}, ${row.id}, 'member')`;
  return row;
}

async function insertSession({ workspaceId, userId = null, title, kind = "chat" }) {
  const [row] = await sql`
    insert into sessions (workspace_id, user_id, title, kind)
    values (${workspaceId}, ${userId}, ${title}, ${kind})
    returning id`;
  return row;
}

/**
 * A task on a workspace's board. The numbers start high because the overview
 * test below inserts numbers 2 and 3 into workspace A by hand.
 */
let nextTaskNumber = 900;
async function insertTask({ workspaceId, title, status, archived = false }) {
  const [row] = await sql`
    insert into tasks (workspace_id, number, title, status, archived_at)
    values (${workspaceId}, ${nextTaskNumber++}, ${title}, ${status},
      ${archived ? new Date() : null})
    returning id, number`;
  return row;
}

before(async () => {
  dbModule = await import("../src/server/db/index.ts");
  userA = await user("Ada Director");
  userB = await user("Bea Member");
  workspaceA = await workspace("Director tools A", [[userA, "admin"], [userB, "member"]]);
  workspaceB = await workspace("Director tools B", [[userB, "admin"]]);
  otherChat = await insertSession({
    workspaceId: workspaceA.id,
    userId: userB.id,
    title: "Bea's private chat",
  });
});

after(async () => {
  for (const id of userIds) await sql`delete from users where id = ${id}`.catch(() => null);
  for (const id of workspaceIds) await sql`delete from workspaces where id = ${id}`.catch(() => null);
  for (const id of organizationIds) await sql`delete from organizations where id = ${id}`.catch(() => null);
  if (dbModule) await dbModule.closeDb();
});

// ---------------------------------------------------------------------------
// Registry: directors and workspace agents get different tools
// ---------------------------------------------------------------------------

test("toolSpecsFor separates the director set from the workspace set exactly", () => {
  assert.deepEqual(names("manager"), [...MANAGER_TOOLS].sort());
  assert.deepEqual(names("worker"), [...WORKER_TOOLS].sort());
  assert.deepEqual(
    names("director"),
    [
      ...DIRECTOR_TOOLS,
      ...DIRECTOR_GITHUB_TOOLS,
      ...DIRECTOR_SHARED_TOOLS,
    ].sort()
  );

  for (const name of [
    ...DIRECTOR_TOOLS,
    ...DIRECTOR_GITHUB_TOOLS,
  ]) {
    assert.ok(registry.toolFor(name, "director"), `director can call ${name}`);
    assert.equal(registry.toolFor(name, "manager"), undefined, `manager cannot call ${name}`);
    assert.equal(registry.toolFor(name, "worker"), undefined, `worker cannot call ${name}`);
    assert.ok(!names("manager").includes(name));
    assert.ok(!names("worker").includes(name));
  }
  for (const name of [...MANAGER_TOOLS, "list_tasks"]) {
    if (DIRECTOR_TOOLS.includes(name) || DIRECTOR_SHARED_TOOLS.includes(name)) continue;
    assert.equal(registry.toolFor(name, "director"), undefined, `director cannot call ${name}`);
    assert.ok(!names("director").includes(name));
  }
});

test("every director tool has a handler and a portable input schema", () => {
  assert.equal(Object.keys(directorTools).length, DIRECTOR_TOOLS.length);
  for (const handler of Object.values(directorTools)) {
    assert.equal(typeof handler, "function");
  }
  for (const spec of registry.toolSpecsFor("director")) {
    assert.equal(spec.inputSchema.type, "object", `${spec.name}: object input`);
    const text = JSON.stringify(spec.inputSchema);
    assert.ok(!text.includes('"$ref"'), `${spec.name}: no $ref`);
    assert.ok(!text.includes('"$schema"'), `${spec.name}: no $schema`);
    assert.ok(!/"type":\[/.test(text), `${spec.name}: no nullable unions`);
  }
});

// ---------------------------------------------------------------------------
// Membership: a workspace the caller cannot open is refused before any read
// ---------------------------------------------------------------------------

test("a non-member workspace is refused for reads and writes", async (t) => {
  const ctx = ctxFor(userA.id, workspaceA);

  assert.deepEqual(
    (await call("listWorkspaces", ctx, {})).includes(workspaceB.slug),
    false,
    "another workspace is not listed"
  );
  for (const [tool, input] of [
    ["getWorkspace", { workspace: workspaceB.id }],
    ["getWorkspace", { workspace: workspaceB.slug }],
    ["listWorkspaceMembers", { workspace: workspaceB.id }],
    ["listWorkspaceRepositories", { workspace: workspaceB.id }],
    ["addWorkspaceRepository", { workspace: workspaceB.id, url: "https://github.com/acme/web" }],
    ["updateWorkspaceRepository", { workspace: workspaceB.id, repository: "web", description: "x" }],
    ["deleteWorkspaceRepository", { workspace: workspaceB.id, repository: "web" }],
    ["listWorkspaceAgents", { workspace: workspaceB.id }],
    ["listWorkspaceSessions", { workspace: workspaceB.id }],
    ["updateWorkspace", { workspace: workspaceB.id, name: "Hijacked" }],
    ["createWorkspaceAgent", {
      workspace: workspaceB.id,
      name: "Spy",
      role: "manager",
      instructions: "no",
      runtimes: [{ runtime: "x", model: "y" }],
    }],
    ["notifyUser", { workspace: workspaceB.id, title: "Hi" }],
    ["listRunIssues", { workspace: workspaceB.id }],
  ]) {
    assert.equal(
      await errorOf(() => call(tool, ctx, input)),
      "Workspace not found",
      `${tool} refuses another user's workspace`
    );
  }
  // So is another user's organization, which isn't even said to exist.
  const organization = workspaceB.organization_id;
  for (const [tool, input] of [
    ["listOrganizationMembers", {}],
    ["searchOrganizationUsers", { query: "Ada" }],
    ["addOrganizationMember", { user: userA.id, role: "admin" }],
  ]) {
    assert.match(
      await errorOf(() => call(tool, ctx, { organization, ...input })),
      /^No organization/,
      `${tool} refuses another user's organization`
    );
  }
  // An unknown workspace is a 404-like answer.
  for (const ref of [randomUUID(), "no-such-director-workspace"]) {
    assert.equal(
      await errorOf(() => call("getWorkspace", ctx, { workspace: ref })),
      "Workspace not found"
    );
  }
});

test("a member cannot mutate a workspace or its people", async (t) => {
  // userB is a member of workspace A, not its admin.
  const ctx = ctxFor(userB.id, workspaceA);
  const before = await sql`select name, description from workspaces where id = ${workspaceA.id}`;

  for (const [tool, input] of [
    ["updateWorkspace", { workspace: workspaceA.id, name: "Member edit" }],
    ["listWorkspaceMembers", { workspace: workspaceA.id }],
    ["addWorkspaceRepository", { workspace: workspaceA.id, url: "https://github.com/acme/web", public: true }],
    ["updateWorkspaceRepository", { workspace: workspaceA.id, repository: "web", description: "x" }],
    ["deleteWorkspaceRepository", { workspace: workspaceA.id, repository: "web" }],
  ]) {
    assert.equal(
      await errorOf(() => call(tool, ctx, input)),
      "Only workspace admins can do that",
      `${tool} refuses a plain member`
    );
  }
  const organization = workspaceA.organization_id;
  for (const [tool, input] of [
    ["listOrganizationMembers", {}],
    ["searchOrganizationUsers", { query: "Ada" }],
    ["addOrganizationMember", { user: userA.id, role: "member" }],
    ["updateOrganizationMember", { user: userB.id, role: "admin" }],
    ["removeOrganizationMember", { user: userA.id }],
  ]) {
    assert.equal(
      await errorOf(() => call(tool, ctx, { organization, ...input })),
      "Only the organization's admins can do that",
      `${tool} refuses a plain member`
    );
  }
  const after = await sql`select name, description from workspaces where id = ${workspaceA.id}`;
  assert.deepEqual(after[0], before[0], "nothing was changed");
  // Agents are each member's own: a member's
  // director creates theirs, checked like any other agent.
  assert.equal(
    await errorOf(() =>
      call("createWorkspaceAgent", ctx, {
        workspace: workspaceA.id,
        name: "Member agent",
        role: "worker",
        instructions: "no",
        runtimes: [{ runtime: "x", model: "y" }],
      })
    ),
    'Unknown runtime "x" (primary).'
  );
  const members = await sql`
    select user_id, role from workspace_members where workspace_id = ${workspaceA.id} order by role`;
  assert.deepEqual(
    members.map((m) => m.role),
    ["admin", "member"],
    "no role changed and nobody was removed"
  );
});

test("an admin searches accounts and adds one to the organization", async (t) => {
  const newcomer = await user(`Nia Newcomer ${randomUUID().slice(0, 8)}`);
  const ctx = ctxFor(userA.id, workspaceA);

  const organization = workspaceA.organization_id;
  const mine = JSON.parse(await call("listOrganizations", ctx, {})).organizations;
  assert.deepEqual(
    mine.map(({ id, role, members, workspaces }) => ({ id, role, members, workspaces })),
    [{ id: organization, role: "admin", members: 2, workspaces: 1 }]
  );

  // Search matches names and emails and leaves out people already in the
  // organization. A name only one of the user's organizations has names it.
  const found = JSON.parse(
    await call("searchOrganizationUsers", ctx, {
      organization: "director tools a ORG",
      query: newcomer.name,
    })
  );
  assert.deepEqual(found.users.map((u) => u.id), [newcomer.id]);
  assert.deepEqual(Object.keys(found.users[0]).sort(), ["avatarUrl", "email", "id", "name"]);
  const existing = JSON.parse(
    await call("searchOrganizationUsers", ctx, { organization, query: "Ada Director" })
  );
  assert.ok(!existing.users.some((u) => u.id === userA.id));

  // An empty query is refused and an unknown id can't be added.
  assert.equal(
    await errorOf(() => call("searchOrganizationUsers", ctx, { organization, query: "   " })),
    "Pass a name or email to search for."
  );
  assert.equal(
    await errorOf(() =>
      call("addOrganizationMember", ctx, { organization, user: randomUUID(), role: "member" })
    ),
    "Account not found"
  );

  const added = JSON.parse(
    await call("addOrganizationMember", ctx, {
      organization,
      user: newcomer.id,
      role: "member",
    })
  );
  assert.equal(added.member.userId, newcomer.id);
  assert.equal(added.member.role, "member");
  const [row] = await sql`
    select role from workspace_members
    where workspace_id = ${workspaceA.id} and user_id = ${newcomer.id}`;
  assert.equal(row.role, "member");

  // They are a member now: the search leaves them out and adding again is
  // refused.
  const after = JSON.parse(
    await call("searchOrganizationUsers", ctx, { organization, query: newcomer.name })
  );
  assert.deepEqual(after.users, []);
  assert.equal(
    await errorOf(() => call("addOrganizationMember", ctx, { organization, user: newcomer.id })),
    "That account is already in this organization."
  );

  // A role holds in all its workspaces, and leaving it takes them away.
  const listed = JSON.parse(await call("listWorkspaceMembers", ctx, { workspace: workspaceA.id }));
  assert.ok(listed.members.some((m) => m.userId === newcomer.id && m.role === "member"));
  await call("updateOrganizationMember", ctx, { organization, user: newcomer.id, role: "admin" });
  const promoted = JSON.parse(await call("listOrganizationMembers", ctx, { organization }));
  assert.equal(promoted.members.find((m) => m.userId === newcomer.id).role, "admin");
  await call("removeOrganizationMember", ctx, { organization, user: newcomer.id });
  const left = await sql`
    select 1 from workspace_members
    where workspace_id = ${workspaceA.id} and user_id = ${newcomer.id}`;
  assert.equal(left.length, 0);
  assert.equal(
    await errorOf(() => call("removeOrganizationMember", ctx, { organization, user: newcomer.id })),
    "Member not found"
  );
});

test("a director creates a workspace in an organization, and moves one", async () => {
  const ctx = ctxFor(userA.id, workspaceA);
  const { workspace: created } = JSON.parse(
    await call("createWorkspace", ctx, {
      name: `Director made ${randomUUID().slice(0, 8)}`,
      organization: workspaceA.organization_id,
    })
  );
  workspaceIds.push(created.id);
  assert.equal(created.organization.id, workspaceA.organization_id);
  const read = JSON.parse(await call("getWorkspace", ctxFor(userB.id, workspaceA), { workspace: created.id }));
  assert.deepEqual([read.workspace.role, read.workspace.organization.id], ["member", workspaceA.organization_id]);

  // Another person's organization looks like one that doesn't exist.
  assert.match(
    await errorOf(() =>
      call("updateWorkspace", ctx, { workspace: created.id, organization: workspaceB.organization_id })
    ),
    /^No organization/
  );
  const target = await workspace("Director target", [[userA, "admin"]]);
  const { workspace: moved } = JSON.parse(
    await call("updateWorkspace", ctx, { workspace: created.id, organization: target.organization_id })
  );
  assert.equal(moved.organization.id, target.organization_id);
  assert.equal(
    await errorOf(() => call("getWorkspace", ctxFor(userB.id, workspaceA), { workspace: created.id })),
    "Workspace not found"
  );
  // The overview test below counts Ada's workspaces.
  await sql`delete from workspaces where id in ${sql([created.id, target.id])}`;
});

// ---------------------------------------------------------------------------
// Repositories: admins attach, change and remove; members see their own access
// ---------------------------------------------------------------------------

test("an admin manages a workspace's repositories through the director tools", async (t) => {
  const suffix = randomUUID().slice(0, 8);
  const seedName = `seed-${suffix}`;
  const [seed] = await sql`
    insert into repositories (workspace_id, name, url, description, default_branch)
    values (${workspaceA.id}, ${seedName}, ${`https://github.com/acme/${seedName}`}, 'Seeded', 'main')
    returning id, name`;
  t.after(async () => {
    await sql`delete from repositories where workspace_id = ${workspaceA.id} and name in (${seedName}, ${`added-${suffix}`})`;
  });
  const ctx = ctxFor(userA.id, workspaceA);

  // Any member may read the list, with their own access on each.
  const listed = JSON.parse(await call("listWorkspaceRepositories", ctxFor(userB.id, workspaceA), { workspace: workspaceA.id }));
  const found = listed.repositories.find((repo) => repo.id === seed.id);
  assert.ok(found, "the workspace's repository is listed");
  assert.equal(found.name, seedName);
  assert.equal(found.access, null, "a member sees only their own access");
  assert.equal(found.public, false);

  // An update by name changes only the fields sent and returns the repository.
  const updated = JSON.parse(
    await call("updateWorkspaceRepository", ctx, {
      workspace: workspaceA.slug,
      repository: seedName,
      description: "Updated from the director",
      readOnly: true,
      deleteBranchAfterMerge: true,
    })
  );
  assert.equal(updated.repository.id, seed.id);
  assert.equal(updated.repository.description, "Updated from the director");
  assert.equal(updated.repository.readOnly, true);
  assert.equal(updated.repository.deleteBranchAfterMerge, true);
  const [updatedRow] = await sql`
    select description, read_only, delete_branch_after_merge from repositories where id = ${seed.id}`;
  assert.equal(updatedRow.description, "Updated from the director");
  assert.equal(updatedRow.read_only, true);
  assert.equal(updatedRow.delete_branch_after_merge, true);
  assert.equal(
    await errorOf(() =>
      call("updateWorkspaceRepository", ctx, { workspace: workspaceA.id, repository: seedName })
    ),
    "Nothing to change. Pass at least one of name, description, defaultBranch, deleteBranchAfterMerge, readOnly or refresh."
  );

  // Adding a public repository checks the host; the fake GitHub names its branch.
  const realFetch = globalThis.fetch;
  const addedName = `added-${suffix}`;
  globalThis.fetch = async (url) => {
    const target = new URL(url);
    if (target.host === "api.github.com" && target.pathname === `/repos/acme/${addedName}`) {
      return new Response(JSON.stringify({ default_branch: "trunk" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new TypeError(`unexpected fetch ${target}`);
  };
  let added;
  try {
    added = JSON.parse(
      await call("addWorkspaceRepository", ctx, {
        workspace: workspaceA.id,
        url: `https://github.com/acme/${addedName}`,
        public: true,
        description: "Added from the director",
        deleteBranchAfterMerge: true,
      })
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(added.repository.name, addedName);
  assert.equal(added.repository.url, `https://github.com/acme/${addedName}`);
  assert.equal(added.repository.defaultBranch, "trunk");
  assert.equal(added.repository.public, true);
  assert.equal(added.repository.deleteBranchAfterMerge, true);
  assert.equal(
    await errorOf(() =>
      call("addWorkspaceRepository", ctx, {
        workspace: workspaceA.id,
        url: `https://github.com/acme/other-${suffix}`,
        public: true,
        credentialId: randomUUID(),
      })
    ),
    "Choose either public: true or a credentialId, not both."
  );

  // A repository can be named by URL too, and deleting it leaves nothing behind.
  const removed = JSON.parse(
    await call("deleteWorkspaceRepository", ctx, {
      workspace: workspaceA.id,
      repository: `https://github.com/acme/${addedName}`,
    })
  );
  assert.equal(removed.deleted, true);
  assert.equal(removed.repository.name, addedName);
  assert.match(removed.note, /Branches already pushed to the host stay there/);
  assert.equal((await sql`select 1 from repositories where id = ${added.repository.id}`).length, 0);
  assert.equal(
    await errorOf(() =>
      call("deleteWorkspaceRepository", ctx, { workspace: workspaceA.id, repository: `missing-${suffix}` })
    ),
    `No repository "missing-${suffix}" in this workspace. Repositories: ${seedName}.`
  );
});

// ---------------------------------------------------------------------------
// notify_user: the user's own inbox, never another account's
// ---------------------------------------------------------------------------

test("notify_user writes an inbox item for the caller in that workspace", async (t) => {
  const ctx = ctxFor(userA.id, workspaceA);
  const item = JSON.parse(
    await call("notifyUser", ctx, {
      workspace: workspaceA.slug,
      title: "A run needs you",
      body: "The deploy failed. Open the session to see why.",
      kind: "failure",
    })
  );
  assert.equal(item.item.kind, "failure");
  assert.equal(item.item.title, "A run needs you");
  assert.equal(item.item.workspace.id, workspaceA.id);
  assert.match(item.note, /no email or push/i);

  const rows = await sql`
    select user_id, workspace_id, kind, title, sender, body, unread
    from inbox_items where id = ${item.item.id}`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, userA.id);
  assert.equal(rows[0].workspace_id, workspaceA.id);
  assert.equal(rows[0].kind, "failure");
  assert.equal(rows[0].title, "A run needs you");
  assert.equal(rows[0].sender, "Director");
  assert.match(rows[0].body, /deploy failed/);
  assert.equal(rows[0].unread, true);
});

test("notify_user refuses a member's private session as its link", async (t) => {
  const ctx = ctxFor(userA.id, workspaceA);
  assert.equal(
    await errorOf(() =>
      call("notifyUser", ctx, {
        workspace: workspaceA.id,
        title: "About Bea's chat",
        session: otherChat.id,
      })
    ),
    "No session with that id that you can read in this workspace."
  );
});

// ---------------------------------------------------------------------------
// Sessions: own chats and workspace transcripts only
// ---------------------------------------------------------------------------

test("a director can read the user's own chat and workspace transcripts, never another member's chat", async (t) => {
  const ownChat = await insertSession({
    workspaceId: workspaceA.id,
    userId: userA.id,
    title: "Ada's chat",
  });
  const workflow = await insertSession({
    workspaceId: workspaceA.id,
    userId: null,
    title: "Nightly workflow",
    kind: "workflow",
  });
  const task = await insertTask({
    workspaceId: workspaceA.id,
    title: "A task",
    status: "todo",
  });
  const taskSession = await insertSession({
    workspaceId: workspaceA.id,
    userId: userB.id, // the task's transcript belongs to the workspace
    title: "Task #1",
    kind: "task",
  });
  await sql`update sessions set task_id = ${task.id} where id = ${taskSession.id}`;

  const ctx = ctxFor(userA.id, workspaceA);
  const listed = JSON.parse(await call("listWorkspaceSessions", ctx, { workspace: workspaceA.id }));
  const ids = listed.sessions.map((s) => s.id);
  assert.ok(ids.includes(ownChat.id), "the user's own chat is listed");
  assert.ok(ids.includes(workflow.id), "a workspace workflow transcript is listed");
  assert.ok(ids.includes(taskSession.id), "a task transcript is listed");
  assert.ok(!ids.includes(otherChat.id), "another member's chat is never listed");

  const read = JSON.parse(await call("readSession", ctx, { workspace: workspaceA.id, session: ownChat.id }));
  assert.equal(read.session.id, ownChat.id);
  const readTask = JSON.parse(
    await call("readSession", ctx, { workspace: workspaceA.id, session: taskSession.id })
  );
  assert.equal(readTask.session.kind, "task");

  assert.equal(
    await errorOf(() => call("readSession", ctx, { workspace: workspaceA.id, session: otherChat.id })),
    "No session with that id that you can read in this workspace. list_workspace_sessions lists yours and the workspace's task and workflow transcripts."
  );
  assert.equal(
    await errorOf(() =>
      call("sendManagerMessage", ctx, { workspace: workspaceA.id, session: otherChat.id, message: "hi" })
    ),
    "No chat of yours with that id in this workspace. A director writes only in the user's own chat sessions."
  );
  assert.equal(
    await errorOf(() =>
      call("retrySessionRun", ctx, { workspace: workspaceA.id, session: otherChat.id })
    ),
    "No chat of yours with that id in this workspace. A director writes only in the user's own chat sessions."
  );
  // A workspace admin is not a superuser: the chat stays private even to them.
  assert.equal(
    await errorOf(() => call("readSession", ctx, { workspace: workspaceA.id, session: randomUUID() })),
    "No session with that id that you can read in this workspace. list_workspace_sessions lists yours and the workspace's task and workflow transcripts."
  );
});

// ---------------------------------------------------------------------------
// Tasks: the boards of the workspaces the caller can open
// ---------------------------------------------------------------------------

test("list_workspace_tasks covers the caller's workspaces, one workspace or a status", async (t) => {
  const reviewing = await insertTask({
    workspaceId: workspaceA.id,
    title: "Needs a look",
    status: "in_review",
  });
  const done = await insertTask({
    workspaceId: workspaceA.id,
    title: "Already done",
    status: "done",
  });
  // Archived tasks leave the board, so they are not listed either.
  const archived = await insertTask({
    workspaceId: workspaceA.id,
    title: "Archived review",
    status: "in_review",
    archived: true,
  });
  const elsewhere = await insertTask({
    workspaceId: workspaceB.id,
    title: "Bea's review",
    status: "in_review",
  });
  // A task session, linked from the task as `sessionId`.
  const taskSession = await insertSession({
    workspaceId: workspaceA.id,
    title: "Task work",
    kind: "task",
  });
  await sql`update sessions set task_id = ${reviewing.id} where id = ${taskSession.id}`;

  // userA can open A only, so B's task is never listed.
  const ctx = ctxFor(userA.id, workspaceA);
  const all = JSON.parse(await call("listWorkspaceTasks", ctx, {}));
  const ids = all.tasks.map((task) => task.id);
  assert.ok(ids.includes(reviewing.id));
  assert.ok(ids.includes(done.id));
  assert.ok(!ids.includes(archived.id), "an archived task is left out, as on the board");
  assert.ok(!ids.includes(elsewhere.id), "another user's workspace is not covered");

  const one = all.tasks.find((task) => task.id === reviewing.id);
  assert.equal(one.number, reviewing.number);
  assert.equal(one.title, "Needs a look");
  assert.equal(one.status, "in_review");
  assert.equal(one.priority, "none");
  assert.equal(one.archivedAt, null);
  assert.deepEqual(one.workspace, { id: workspaceA.id, slug: workspaceA.slug });
  assert.equal(one.url, `/tasks/${reviewing.id}`);
  assert.equal(one.sessionId, taskSession.id, "the task's session is linked");
  assert.equal(
    all.tasks.find((task) => task.id === done.id).sessionId,
    null,
    "a task without a session has none"
  );
  assert.equal(all.total, all.tasks.length);

  // One workspace, by slug or id, and a status filter by name or label.
  const bySlug = JSON.parse(
    await call("listWorkspaceTasks", ctx, { workspace: workspaceA.slug, status: "in_review" })
  );
  assert.deepEqual(bySlug.tasks.map((task) => task.id), [reviewing.id]);
  const byLabel = JSON.parse(
    await call("listWorkspaceTasks", ctx, { workspace: workspaceA.id, status: "In review" })
  );
  assert.deepEqual(byLabel.tasks.map((task) => task.id), [reviewing.id]);
  const doneOnly = JSON.parse(await call("listWorkspaceTasks", ctx, { status: "done" }));
  assert.deepEqual(doneOnly.tasks.map((task) => task.id), [done.id]);

  // Archived tasks can be included with the board or listed alone, so a
  // director can find one to restore.
  const included = JSON.parse(
    await call("listWorkspaceTasks", ctx, { workspace: workspaceA.id, archived: "include" })
  );
  const includedIds = included.tasks.map((task) => task.id);
  assert.ok(includedIds.includes(reviewing.id));
  assert.ok(includedIds.includes(archived.id));
  assert.ok(
    included.tasks.find((task) => task.id === archived.id).archivedAt,
    "an archived task shows when it was archived"
  );
  const archivedOnly = JSON.parse(
    await call("listWorkspaceTasks", ctx, { workspace: workspaceA.id, archived: "only" })
  );
  assert.ok(archivedOnly.tasks.every((task) => task.archivedAt !== null));
  assert.deepEqual(archivedOnly.tasks.map((task) => task.id), [archived.id]);

  // A limit cuts the list but `total` still counts everything that matches.
  const limited = JSON.parse(await call("listWorkspaceTasks", ctx, { limit: 1 }));
  assert.equal(limited.tasks.length, 1);
  assert.equal(limited.total, all.total);
  assert.match(limited.note, /raise `limit`/i);

  // A user who can open both workspaces gets both boards, each task with its
  // own workspace's slug.
  const both = JSON.parse(
    await call("listWorkspaceTasks", ctxFor(userB.id, workspaceB), { status: "in_review" })
  );
  assert.deepEqual(
    both.tasks
      .filter((task) => task.id === reviewing.id || task.id === elsewhere.id)
      .map((task) => [task.id, task.workspace.slug])
      .sort(),
    [
      [reviewing.id, workspaceA.slug],
      [elsewhere.id, workspaceB.slug],
    ].sort()
  );

  // Another user's workspace is refused, and a status the board doesn't have.
  assert.equal(
    await errorOf(() => call("listWorkspaceTasks", ctx, { workspace: workspaceB.id })),
    "Workspace not found"
  );
  assert.equal(
    await errorOf(() => call("listWorkspaceTasks", ctx, { status: "completed" })),
    'Unknown task status "completed". The board\'s statuses are backlog, todo, in_progress, in_review, done, cancelled.'
  );
});

test("create_workspace_task creates a task as a member, with labels and an assignee", async (t) => {
  const suffix = randomUUID().slice(0, 8);
  const [label] = await sql`
    insert into task_labels (workspace_id, name, color)
    values (${workspaceA.id}, ${`bug-${suffix}`}, 'red')
    returning id, name`;
  // Tasks are assigned to members.
  const assignee = await member(`worker-${suffix}`, workspaceA);
  const title = `Director-created ${suffix}`;
  t.after(async () => {
    await sql`delete from tasks where workspace_id = ${workspaceA.id} and title = ${title}`;
    await sql`delete from task_labels where id = ${label.id}`;
  });

  // Any member may create a task on the board, so userB (a member, not an
  // admin) may through the director too.
  const ctx = ctxFor(userB.id, workspaceA);
  const created = JSON.parse(
    await call("createWorkspaceTask", ctx, {
      workspace: workspaceA.slug,
      title,
      description: "From a director tool.",
      status: "In review",
      priority: "high",
      assignee: assignee.name,
      labels: [label.name.toUpperCase()],
    })
  );
  assert.equal(created.task.title, title);
  assert.equal(created.task.status, "in_review");
  assert.deepEqual(created.task.workspace, { id: workspaceA.id, slug: workspaceA.slug });
  const [row] = await sql`
    select description, status, priority, assignee_user_id, label_ids
    from tasks where id = ${created.task.id}`;
  assert.equal(row.description, "From a director tool.");
  assert.equal(row.status, "in_review");
  assert.equal(row.priority, "high");
  assert.equal(row.assignee_user_id, assignee.id);
  assert.deepEqual(row.label_ids, [label.id]);
  const [activity] = await sql`
    select actor from task_activity where task_id = ${created.task.id} and kind = 'created'`;
  assert.equal(activity.actor.kind, "agent");

  // A workspace the caller can't open is refused, and nothing is created.
  const ctxA = ctxFor(userA.id, workspaceA);
  assert.equal(
    await errorOf(() =>
      call("createWorkspaceTask", ctxA, { workspace: workspaceB.id, title: "Hidden task" })
    ),
    "Workspace not found"
  );
  const [{ n: hidden }] = await sql`
    select count(*) as n from tasks
    where workspace_id = ${workspaceB.id} and title = 'Hidden task'`;
  assert.equal(hidden, 0);

  // The board's statuses, labels and members only.
  assert.equal(
    await errorOf(() =>
      call("createWorkspaceTask", ctx, {
        workspace: workspaceA.id,
        title: "Bad status",
        status: "completed",
      })
    ),
    'Unknown task status "completed". The board\'s statuses are backlog, todo, in_progress, in_review, done, cancelled.'
  );
  assert.match(
    await errorOf(() =>
      call("createWorkspaceTask", ctx, {
        workspace: workspaceA.id,
        title: "Bad label",
        labels: ["nope"],
      })
    ),
    /No label "nope" in this workspace/
  );
  assert.match(
    await errorOf(() =>
      call("createWorkspaceTask", ctx, {
        workspace: workspaceA.id,
        title: "Bad assignee",
        assignee: "nobody",
      })
    ),
    /No member "nobody" in this workspace/
  );
});

test("get_workspace_task reads description, names, session and activity", async (t) => {
  const suffix = randomUUID().slice(0, 8);
  const [label] = await sql`
    insert into task_labels (workspace_id, name, color)
    values (${workspaceA.id}, ${`read-${suffix}`}, 'blue')
    returning id, name`;
  // Tasks are assigned to members.
  const assignee = await member(`reader-${suffix}`, workspaceA);
  const ctx = ctxFor(userB.id, workspaceA);
  const created = JSON.parse(
    await call("createWorkspaceTask", ctx, {
      workspace: workspaceA.slug,
      title: `Readable ${suffix}`,
      description: "The full brief, with **markdown**.",
      status: "in_review",
      priority: "high",
      assignee: assignee.name,
      labels: [label.name],
    })
  );
  const taskSession = await insertSession({
    workspaceId: workspaceA.id,
    title: `Task #${created.task.number}`,
    kind: "task",
  });
  await sql`update sessions set task_id = ${created.task.id} where id = ${taskSession.id}`;
  await call("commentOnWorkspaceTask", ctx, {
    workspace: workspaceA.id,
    task: created.task.id,
    body: "A comment on the task.",
  });
  t.after(async () => {
    await sql`delete from sessions where id = ${taskSession.id}`;
    await sql`delete from tasks where id = ${created.task.id}`;
    await sql`delete from task_labels where id = ${label.id}`;
  });

  // Any member may read a task, by id or by number.
  const detail = JSON.parse(
    await call("getWorkspaceTask", ctx, {
      workspace: workspaceA.slug,
      task: `#${created.task.number}`,
    })
  );
  assert.equal(detail.task.id, created.task.id);
  assert.equal(detail.task.number, created.task.number);
  assert.equal(detail.task.title, `Readable ${suffix}`);
  assert.equal(detail.task.description, "The full brief, with **markdown**.");
  assert.equal(detail.task.status, "in_review");
  assert.equal(detail.task.priority, "high");
  assert.equal(detail.task.assignee, assignee.name);
  assert.deepEqual(detail.task.labels, [label.name]);
  assert.equal(detail.task.sessionId, taskSession.id);
  assert.equal(detail.task.archived, false);
  assert.equal(detail.task.archivedAt, null);
  assert.deepEqual(detail.task.workspace, { id: workspaceA.id, slug: workspaceA.slug });
  assert.equal(detail.task.url, `/tasks/${created.task.id}`);
  assert.ok(detail.activity.some((entry) => entry.kind === "created"));
  assert.ok(
    detail.activity.some(
      (entry) =>
        entry.kind === "comment" &&
        entry.body === "A comment on the task." &&
        entry.actor.kind === "agent"
    )
  );

  // Another workspace is refused before it is read; a task of another
  // workspace named with this one, and a reference that isn't one, are not found.
  const ctxA = ctxFor(userA.id, workspaceA);
  assert.equal(
    await errorOf(() =>
      call("getWorkspaceTask", ctxA, { workspace: workspaceB.id, task: created.task.id })
    ),
    "Workspace not found"
  );
  const hidden = await insertTask({
    workspaceId: workspaceB.id,
    title: "Hidden from A",
    status: "todo",
  });
  assert.equal(
    await errorOf(() =>
      call("getWorkspaceTask", ctxA, { workspace: workspaceA.id, task: hidden.id })
    ),
    `No task ${hidden.id} in this workspace.`
  );
  assert.equal(
    await errorOf(() =>
      call("getWorkspaceTask", ctx, { workspace: workspaceA.id, task: "not-a-task" })
    ),
    'No task "not-a-task" in this workspace.'
  );
});

test("update_workspace_task edits every field, archives, restores and reports changes", async (t) => {
  const suffix = randomUUID().slice(0, 8);
  const [label] = await sql`
    insert into task_labels (workspace_id, name, color)
    values (${workspaceA.id}, ${`edit-${suffix}`}, 'red')
    returning id, name`;
  const [otherLabel] = await sql`
    insert into task_labels (workspace_id, name, color)
    values (${workspaceA.id}, ${`other-${suffix}`}, 'green')
    returning id, name`;
  // Tasks are assigned to members.
  const assignee = await member(`editor-${suffix}`, workspaceA);
  const task = await insertTask({
    workspaceId: workspaceA.id,
    title: "Ready for review",
    status: "in_review",
  });
  t.after(async () => {
    await sql`delete from tasks where id = ${task.id}`;
    await sql`delete from task_labels where id in (${label.id}, ${otherLabel.id})`;
  });

  // The board lets any member edit a task, so userB (a member, not an admin) may.
  const ctx = ctxFor(userB.id, workspaceA);
  const updated = JSON.parse(
    await call("updateWorkspaceTask", ctx, {
      workspace: workspaceA.slug,
      task: task.id,
      title: "Updated title",
      description: "New description",
      status: "Done",
      priority: "high",
      assignee: assignee.name,
      labels: [label.name.toUpperCase()],
      archived: true,
    })
  );
  assert.equal(updated.changed, true);
  assert.equal(updated.task.id, task.id);
  assert.equal(updated.task.number, task.number);
  assert.equal(updated.task.title, "Updated title");
  assert.equal(updated.task.description, "New description");
  assert.equal(updated.task.status, "done");
  assert.equal(updated.task.priority, "high");
  assert.equal(updated.task.assignee, assignee.name);
  assert.deepEqual(updated.task.labels, [label.name]);
  assert.ok(updated.task.completedAt, "a done task records when it was completed");
  assert.ok(updated.task.archivedAt, "an archived task records when it was archived");
  assert.equal(updated.task.archived, true);
  assert.deepEqual(updated.task.workspace, { id: workspaceA.id, slug: workspaceA.slug });
  for (const change of [
    "title → “Updated title”",
    "status → Done",
    "priority → High",
    `assignee → ${assignee.name}`,
    `labels + ${label.name}`,
    "description updated",
    "archived",
  ]) {
    assert.ok(updated.changes.includes(change), `changes names ${change}: ${JSON.stringify(updated.changes)}`);
  }

  // The board's own update ran: fields, completion time and activity entries.
  const [row] = await sql`
    select title, description, status, priority, assignee_user_id, label_ids, archived_at, completed_at
    from tasks where id = ${task.id}`;
  assert.equal(row.title, "Updated title");
  assert.equal(row.description, "New description");
  assert.equal(row.status, "done");
  assert.equal(row.priority, "high");
  assert.equal(row.assignee_user_id, assignee.id);
  assert.deepEqual(row.label_ids, [label.id]);
  assert.ok(row.archived_at);
  assert.ok(row.completed_at);
  const activity = await sql`
    select kind, data, actor from task_activity where task_id = ${task.id} order by created_at, id`;
  const kinds = activity.map((entry) => entry.kind);
  for (const kind of ["title", "status", "priority", "assignee", "labels"]) {
    assert.ok(kinds.includes(kind), `activity records ${kind}`);
  }
  assert.ok(!kinds.includes("archived"), "archiving adds no activity entry");
  const statusEntry = activity.find((entry) => entry.kind === "status");
  assert.deepEqual(statusEntry.data, { from: "in_review", to: "done" });
  assert.equal(statusEntry.actor.kind, "agent");

  // Restoring and changing labels by number works, and reports each change.
  const restored = JSON.parse(
    await call("updateWorkspaceTask", ctx, {
      workspace: workspaceA.id,
      task: `#${task.number}`,
      archived: false,
      add_labels: [otherLabel.name],
      remove_labels: [label.name],
      description: "Second description",
    })
  );
  assert.equal(restored.changed, true);
  assert.equal(restored.task.archived, false);
  assert.equal(restored.task.archivedAt, null);
  assert.equal(restored.task.description, "Second description");
  assert.deepEqual(restored.task.labels, [otherLabel.name]);
  assert.ok(restored.changes.includes("restored"));
  assert.ok(restored.changes.includes("description updated"));
  assert.ok(restored.changes.some((change) => change.includes(`labels + ${otherLabel.name}`)));
  assert.ok(restored.changes.some((change) => change.includes(`labels − ${label.name}`)));

  // "none" unassigns; a move to the same status changes nothing.
  const unassigned = JSON.parse(
    await call("updateWorkspaceTask", ctx, {
      workspace: workspaceA.id,
      task: task.id,
      assignee: "none",
    })
  );
  assert.equal(unassigned.task.assignee, null);
  assert.ok(unassigned.changes.includes("assignee → unassigned"));
  const [assigneeRow] = await sql`select assignee_user_id from tasks where id = ${task.id}`;
  assert.equal(assigneeRow.assignee_user_id, null);
  const same = JSON.parse(
    await call("updateWorkspaceTask", ctx, {
      workspace: workspaceA.id,
      task: task.id,
      status: "Done",
    })
  );
  assert.equal(same.changed, false);
  assert.deepEqual(same.changes, []);

  // Input the board refuses is refused here too, and nothing changes.
  assert.equal(
    await errorOf(() => call("updateWorkspaceTask", ctx, { workspace: workspaceA.id, task: task.id })),
    "Nothing to change. Pass at least one of title, description, status, priority, assignee, labels, add_labels, remove_labels or archived."
  );
  assert.equal(
    await errorOf(() =>
      call("updateWorkspaceTask", ctx, {
        workspace: workspaceA.id,
        task: task.id,
        status: "completed",
      })
    ),
    'Unknown task status "completed". The board\'s statuses are backlog, todo, in_progress, in_review, done, cancelled.'
  );
  assert.match(
    await errorOf(() =>
      call("updateWorkspaceTask", ctx, {
        workspace: workspaceA.id,
        task: task.id,
        labels: ["nope"],
      })
    ),
    /No label "nope" in this workspace/
  );
  assert.match(
    await errorOf(() =>
      call("updateWorkspaceTask", ctx, {
        workspace: workspaceA.id,
        task: task.id,
        assignee: "nobody",
      })
    ),
    /No member "nobody" in this workspace/
  );
  const [stillDone] = await sql`select status, label_ids from tasks where id = ${task.id}`;
  assert.equal(stillDone.status, "done");
  assert.deepEqual(stillDone.label_ids, [otherLabel.id]);

  // A task in a workspace the caller can't open is refused before it is read;
  // another workspace's task named with this one, and a bad reference, are not
  // found and nothing changes.
  const ctxA = ctxFor(userA.id, workspaceA);
  const hidden = await insertTask({
    workspaceId: workspaceB.id,
    title: "Bea's only task",
    status: "in_review",
  });
  assert.equal(
    await errorOf(() =>
      call("updateWorkspaceTask", ctxA, {
        workspace: workspaceB.id,
        task: hidden.id,
        status: "todo",
      })
    ),
    "Workspace not found"
  );
  assert.equal(
    await errorOf(() =>
      call("updateWorkspaceTask", ctxA, {
        workspace: workspaceA.id,
        task: hidden.id,
        status: "todo",
      })
    ),
    `No task ${hidden.id} in this workspace.`
  );
  assert.equal(
    await errorOf(() =>
      call("updateWorkspaceTask", ctxA, {
        workspace: workspaceA.id,
        task: "not-a-task",
        status: "todo",
      })
    ),
    'No task "not-a-task" in this workspace.'
  );
  const [stillHidden] = await sql`select status from tasks where id = ${hidden.id}`;
  assert.equal(stillHidden.status, "in_review", "no task of another workspace moved");
});

test("comment_on_workspace_task writes a comment as the director and refuses outsiders", async (t) => {
  const task = await insertTask({
    workspaceId: workspaceA.id,
    title: "Talk about this",
    status: "todo",
  });
  const ctx = ctxFor(userB.id, workspaceA);
  const commented = JSON.parse(
    await call("commentOnWorkspaceTask", ctx, {
      workspace: workspaceA.slug,
      task: `#${task.number}`,
      body: "Looks good to me.",
    })
  );
  assert.equal(commented.task.id, task.id);
  assert.equal(commented.task.number, task.number);
  assert.equal(commented.task.title, "Talk about this");
  assert.deepEqual(commented.task.workspace, { id: workspaceA.id, slug: workspaceA.slug });
  assert.equal(commented.comment.kind, "comment");
  assert.equal(commented.comment.body, "Looks good to me.");
  assert.equal(commented.comment.actor.kind, "agent");
  const [row] = await sql`
    select kind, data, actor from task_activity where id = ${commented.comment.id}`;
  assert.equal(row.kind, "comment");
  assert.deepEqual(row.data, { body: "Looks good to me." });
  assert.equal(row.actor.kind, "agent");

  assert.equal(
    await errorOf(() =>
      call("commentOnWorkspaceTask", ctx, {
        workspace: workspaceA.id,
        task: task.id,
        body: "   ",
      })
    ),
    "`body` must not be empty"
  );
  const ctxA = ctxFor(userA.id, workspaceA);
  const hidden = await insertTask({
    workspaceId: workspaceB.id,
    title: "No comments here",
    status: "todo",
  });
  assert.equal(
    await errorOf(() =>
      call("commentOnWorkspaceTask", ctxA, {
        workspace: workspaceB.id,
        task: hidden.id,
        body: "Refused",
      })
    ),
    "Workspace not found"
  );
  assert.equal(
    await errorOf(() =>
      call("commentOnWorkspaceTask", ctxA, {
        workspace: workspaceA.id,
        task: hidden.id,
        body: "Refused",
      })
    ),
    `No task ${hidden.id} in this workspace.`
  );
  const comments = await sql`
    select id from task_activity where task_id = ${hidden.id} and kind = 'comment'`;
  assert.equal(comments.length, 0, "no comment was written to another workspace's task");
});

test("delete_workspace_task deletes the task and its session for good", async (t) => {
  const task = await insertTask({
    workspaceId: workspaceA.id,
    title: "Delete me",
    status: "todo",
  });
  const taskSession = await insertSession({
    workspaceId: workspaceA.id,
    title: "Task work",
    kind: "task",
  });
  await sql`update sessions set task_id = ${task.id} where id = ${taskSession.id}`;
  const ctx = ctxFor(userB.id, workspaceA);
  await call("commentOnWorkspaceTask", ctx, {
    workspace: workspaceA.id,
    task: task.id,
    body: "Before delete",
  });

  // Any member may delete a task, as on the board; its session goes with it.
  const deleted = JSON.parse(
    await call("deleteWorkspaceTask", ctx, {
      workspace: workspaceA.slug,
      task: `#${task.number}`,
    })
  );
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.task.id, task.id);
  assert.equal(deleted.task.number, task.number);
  assert.equal(deleted.task.title, "Delete me");
  assert.deepEqual(deleted.task.workspace, { id: workspaceA.id, slug: workspaceA.slug });
  assert.equal((await sql`select id from tasks where id = ${task.id}`).length, 0);
  assert.equal((await sql`select id from sessions where id = ${taskSession.id}`).length, 0);
  assert.equal((await sql`select id from task_activity where task_id = ${task.id}`).length, 0);

  // A task in a workspace the caller can't open is refused; another
  // workspace's task named with this one, and a bad reference, are not found
  // and nothing is deleted.
  const ctxA = ctxFor(userA.id, workspaceA);
  const hidden = await insertTask({
    workspaceId: workspaceB.id,
    title: "Untouchable",
    status: "todo",
  });
  assert.equal(
    await errorOf(() =>
      call("deleteWorkspaceTask", ctxA, { workspace: workspaceB.id, task: hidden.id })
    ),
    "Workspace not found"
  );
  assert.equal(
    await errorOf(() =>
      call("deleteWorkspaceTask", ctxA, { workspace: workspaceA.id, task: hidden.id })
    ),
    `No task ${hidden.id} in this workspace.`
  );
  assert.equal(
    await errorOf(() =>
      call("deleteWorkspaceTask", ctxA, { workspace: workspaceA.id, task: "not-a-task" })
    ),
    'No task "not-a-task" in this workspace.'
  );
  const [stillHidden] = await sql`select id from tasks where id = ${hidden.id}`;
  assert.equal(stillHidden.id, hidden.id, "another workspace's task was not deleted");
});

// ---------------------------------------------------------------------------
// Escalations: a member's own workspaces only
// ---------------------------------------------------------------------------

test("resolve_escalation cannot touch an escalation in another user's workspace", async (t) => {
  const [escalation] = await sql`
    insert into escalations (workspace_id, source, source_key, severity, title, body, status)
    values (${workspaceB.id}, 'watchdog', ${`test-${randomUUID()}`}, 'critical',
      'A run failed', 'The nightly run failed.', 'open')
    returning id`;

  const outsider = ctxFor(userA.id, workspaceA);
  assert.equal(
    await errorOf(() => call("resolveEscalation", outsider, { escalation: escalation.id, note: "mine" })),
    "No escalation with that id that you may resolve. You can resolve your own sessions' escalations, or any in a workspace you administer."
  );
  const [untouched] = await sql`
    select status, resolution from escalations where id = ${escalation.id}`;
  assert.equal(untouched.status, "open");
  assert.equal(untouched.resolution, "");

  // The workspace's own admin can resolve it.
  const owner = ctxFor(userB.id, workspaceB);
  const resolved = JSON.parse(
    await call("resolveEscalation", owner, {
      escalation: escalation.id,
      note: "Retried the run; it passed.",
    })
  );
  assert.equal(resolved.escalation.status, "resolved");
  const [noted] = await sql`select resolution from escalations where id = ${escalation.id}`;
  assert.equal(noted.resolution, "Retried the run; it passed.");
  assert.equal(resolved.escalation.workspace.id, workspaceB.id);
  assert.equal(resolved.escalation.directorSessionId, owner.sessionId);
  const [stored] = await sql`
    select status, resolution from escalations where id = ${escalation.id}`;
  assert.equal(stored.status, "resolved");
  assert.equal(stored.resolution, "Retried the run; it passed.");

  // list_escalations only shows the caller's workspaces.
  await sql`
    insert into escalations (workspace_id, source, source_key, severity, title, body, status)
    values (${workspaceA.id}, 'watchdog', ${`test-${randomUUID()}`}, 'warning',
      'An A problem', 'Only A members may see this.', 'open')`;
  const seenByA = JSON.parse(await call("listEscalations", ctxFor(userA.id, workspaceA), {}));
  assert.ok(seenByA.escalations.every((e) => e.workspace.id === workspaceA.id));
  assert.ok(seenByA.escalations.some((e) => e.title === "An A problem"));
  assert.ok(!seenByA.escalations.some((e) => e.id === escalation.id));
});

// ---------------------------------------------------------------------------
// Insights: aggregates and run issues stay inside the caller's workspaces
// ---------------------------------------------------------------------------

test("get_platform_overview counts only the caller's workspaces", async (t) => {
  const ctx = ctxFor(userA.id, workspaceA);
  const ctxB = ctxFor(userB.id, workspaceB);
  // Take the baseline so this test doesn't depend on the order of the others.
  const before = JSON.parse(await call("getPlatformOverview", ctx, {}));
  const beforeB = JSON.parse(await call("getPlatformOverview", ctxB, {}));
  assert.equal(before.workspaces, 1);
  assert.equal(beforeB.workspaces, 2);
  const ownChat = await insertSession({
    workspaceId: workspaceA.id,
    userId: userA.id,
    title: "Overview chat",
  });
  const otherChatB = await insertSession({
    workspaceId: workspaceB.id,
    userId: userB.id,
    title: "B chat",
  });
  // One active run in A, one failed run in A, one failed run in B.
  await sql`
    insert into runs (id, session_id, status, assignment, lease_expires_at)
    values (${`run-${randomUUID()}`}, ${ownChat.id}, 'running', ${sql.json({})}, now() + 60000)`;
  await sql`
    insert into runs (id, session_id, status, assignment, lease_expires_at, finished_at)
    values (${`run-${randomUUID()}`}, ${ownChat.id}, 'failed', ${sql.json({})}, now(),
      now() - 3600000)`;
  await sql`
    insert into runs (id, session_id, status, assignment, lease_expires_at, finished_at)
    values (${`run-${randomUUID()}`}, ${otherChatB.id}, 'failed', ${sql.json({})}, now(),
      now() - 3600000)`;
  // Tasks: one open in A, one in review in A, one open in B.
  await sql`
    insert into tasks (workspace_id, number, title, status) values
      (${workspaceA.id}, 2, 'Open in A', 'todo'),
      (${workspaceA.id}, 3, 'Review in A', 'in_review'),
      (${workspaceB.id}, 1, 'Open in B', 'todo')`;
  // An unread inbox item for the caller in A; one in B is not the caller's.
  await sql`
    insert into inbox_items (workspace_id, user_id, kind, title, sender)
    values (${workspaceA.id}, ${userA.id}, 'failure', 'Unread A', 'Director')`;

  const overview = JSON.parse(await call("getPlatformOverview", ctx, {}));
  assert.equal(overview.workspaces, 1);
  assert.equal(overview.activeRuns, before.activeRuns + 1);
  assert.equal(overview.failedRuns24h, before.failedRuns24h + 1);
  assert.equal(overview.openTasks, before.openTasks + 2);
  assert.equal(overview.tasksInReview, before.tasksInReview + 1);
  assert.equal(overview.openEscalations, before.openEscalations);
  assert.equal(overview.unreadInbox, before.unreadInbox + 1);

  // userB sees A and B, so both new failed runs count for them.
  const overviewB = JSON.parse(await call("getPlatformOverview", ctxB, {}));
  assert.equal(overviewB.workspaces, 2);
  assert.equal(overviewB.failedRuns24h, beforeB.failedRuns24h + 2);
});

test("list_run_issues hides issues of another member's chat", async (t) => {
  const ownChat = await insertSession({
    workspaceId: workspaceA.id,
    userId: userA.id,
    title: "Issues chat",
  });
  const runId = `run-${randomUUID()}`;
  const [ownIssue] = await sql`
    insert into run_issues (run_id, session_id, workspace_id, source, kind, message, details)
    values (${runId}, ${ownChat.id}, ${workspaceA.id}, 'runner', 'sandbox-exit', 'own issue',
      ${sql.json({ output: "tail of own console" })}) returning id`;
  const [otherIssue] = await sql`
    insert into run_issues (run_id, session_id, workspace_id, source, kind, message, details)
    values (${`run-${randomUUID()}`}, ${otherChat.id}, ${workspaceA.id}, 'runner', 'sandbox-exit',
      'other member issue', ${sql.json({})}) returning id`;
  const [runtimeless] = await sql`
    insert into run_issues (run_id, session_id, workspace_id, source, kind, message, details)
    values (${`run-${randomUUID()}`}, null, ${workspaceA.id}, 'backend', 'requeued', 'no session',
      ${sql.json({})}) returning id`;

  const ctx = ctxFor(userA.id, workspaceA);
  const listed = JSON.parse(await call("listRunIssues", ctx, { workspace: workspaceA.id }));
  const ids = listed.issues.map((issue) => issue.id);
  assert.ok(ids.includes(ownIssue.id));
  assert.ok(ids.includes(runtimeless.id));
  assert.ok(!ids.includes(otherIssue.id), "another member's chat issues are hidden");
  const own = listed.issues.find((issue) => issue.id === ownIssue.id);
  assert.equal(own.details.output, "tail of own console");

  assert.equal(
    await errorOf(() => call("listRunIssues", ctx, { session: otherChat.id })),
    "No session with that id that you can read in this workspace."
  );
  const bySession = JSON.parse(await call("listRunIssues", ctx, { session: ownChat.id }));
  assert.deepEqual(bySession.issues.map((issue) => issue.id), [ownIssue.id]);
});

test("the director's tools know their user's director runs, and nobody else's", async () => {
  // Both can open workspace A, where both directors' sessions are anchored.
  const [ctxA, ctxB] = [ctxFor(userA.id, workspaceA), ctxFor(userB.id, workspaceA)];
  const { recordRunIssue } = await import("../src/server/run-issues.ts");
  const counts = async (ctx) => {
    const { activeRuns, failedRuns24h } = JSON.parse(await call("getPlatformOverview", ctx, {}));
    return { activeRuns, failedRuns24h };
  };
  const before = [await counts(ctxA), await counts(ctxB)];
  const mine = await insertSession({ workspaceId: workspaceA.id, userId: userA.id, title: "A's director" });
  await sql`update sessions set kind = 'director' where id = ${mine.id}`;
  const runId = `run-${randomUUID()}`;
  await sql`
    insert into runs (id, session_id, status, assignment, lease_expires_at, finished_at) values
      (${`run-${randomUUID()}`}, ${mine.id}, 'running', '{}', now() + 60000, null),
      (${runId}, ${mine.id}, 'failed', '{}', now(), now())`;
  await recordRunIssue(null, { runId, source: "backend", kind: "run_failed", message: "Lost it" });

  assert.deepEqual(await counts(ctxA), {
    activeRuns: before[0].activeRuns + 1,
    failedRuns24h: before[0].failedRuns24h + 1,
  });
  assert.deepEqual(await counts(ctxB), before[1]);

  const lists = async (ctx, input) =>
    JSON.parse(await call("listRunIssues", ctx, input)).issues.some((issue) => issue.runId === runId);
  assert.equal(await lists(ctxA, {}), true);
  assert.equal(await lists(ctxA, { workspace: workspaceA.id }), false, "it is in no workspace");
  assert.equal(await lists(ctxB, {}), false);
});
