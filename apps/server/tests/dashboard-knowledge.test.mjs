// The account dashboard's knowledge directory (docs/knowledge-base.md §6.3):
// every article the caller may see, split into director knowledge and
// manager / worker knowledge, scoped to the caller's workspaces. Runs against
// the test database; no server is needed:
//
//   npm run db:test -w app
//   npm run test:dashboard-knowledge -w app
//
// Skipped when the test database can't be reached. Every row created here is
// removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

/** @type {typeof import("../src/server/knowledge/store.ts")} */
let store;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
const userIds = [];
const workspaceIds = [];

const suffix = () => randomUUID().slice(0, 8);

before(async () => {
  store = await import("../src/server/knowledge/store.ts");
  dbModule = await import("../src/server/db/index.ts");
});

after(async () => {
  for (const id of workspaceIds) {
    await sql`delete from knowledge_articles where workspace_id = ${id}`.catch(() => null);
    await sql`delete from workspace_members where workspace_id = ${id}`.catch(() => null);
    await sql`delete from workspaces where id = ${id}`.catch(() => null);
  }
  for (const id of userIds) await sql`delete from users where id = ${id}`.catch(() => null);
  if (dbModule) await dbModule.closeDb();
});

async function user(name) {
  const [row] = await sql`
    insert into users (email, name)
    values (${`dash-knowledge-${suffix()}@example.test`}, ${name})
    returning id`;
  userIds.push(row.id);
  return row.id;
}

async function workspace(name) {
  const [row] = await sql`
    insert into workspaces (name, slug)
    values (${name}, ${`dk-${suffix()}`})
    returning id, name, slug`;
  workspaceIds.push(row.id);
  return row;
}

async function member(workspaceId, userId, role = "member") {
  await sql`
    insert into workspace_members (workspace_id, user_id, role)
    values (${workspaceId}, ${userId}, ${role})`;
}

const create = (workspaceId, userId, title, level = "workspace") =>
  store.createKnowledgeArticle(workspaceId, userId, {
    title,
    summary: `About ${title}`,
    body: `Body of ${title}`,
    level,
  });

test("the dashboard splits director and manager / worker knowledge, scoped to the caller", async (t) => {

  const admin = await user("Dash admin");
  const memberOnly = await user("Dash member");
  const outsider = await user("Dash outsider");
  const noSpaces = await user("Dash no spaces");
  const adminSpace = await workspace("Dash admin space");
  const memberSpace = await workspace("Dash member space");
  const outsiderSpace = await workspace("Dash outsider space");
  await member(adminSpace.id, admin, "admin");
  // The admin is only a plain member of this workspace, like any teammate.
  await member(memberSpace.id, admin, "member");
  await member(memberSpace.id, memberOnly, "admin");
  await member(outsiderSpace.id, outsider, "admin");

  await create(adminSpace.id, admin, "Admin space guide", "workspace");
  await create(adminSpace.id, admin, "Admin director playbook", "director");
  await create(memberSpace.id, memberOnly, "Member space guide", "workspace");
  await create(memberSpace.id, memberOnly, "Member director playbook", "director");
  await create(outsiderSpace.id, outsider, "Outsider secret");

  const result = await store.listDashboardKnowledge(admin);

  // ApexBuild's own articles: the director-level ones only in director
  // knowledge, the workspace-level ones in manager / worker knowledge, all
  // with no workspace attached.
  const directorApex = result.director.filter((item) => item.source === "apex");
  assert.ok(
    directorApex.some(
      (item) => item.slug === "apex-agents" && item.level === "director" && item.workspace === null
    ),
    "apex-agents is director knowledge"
  );
  assert.ok(!result.workspace.some((item) => item.slug === "apex-agents"));
  const workspaceApex = result.workspace.filter((item) => item.source === "apex");
  assert.ok(workspaceApex.length > 0, "workspace built-ins stay visible to managers and workers");
  assert.ok(
    workspaceApex.every((item) => item.level === "workspace" && item.workspace === null),
    "only workspace-level built-ins are in the manager / worker group"
  );

  // Workspace-level articles from every workspace the caller belongs to, with
  // their workspace attached.
  const adminGuide = result.workspace.find((item) => item.title === "Admin space guide");
  assert.equal(adminGuide.source, "workspace");
  assert.equal(adminGuide.level, "workspace");
  assert.equal(adminGuide.updatedBy, "Dash admin");
  assert.deepEqual(adminGuide.workspace, {
    id: adminSpace.id,
    name: adminSpace.name,
    slug: adminSpace.slug,
  });
  assert.ok(
    result.workspace.some((item) => item.title === "Member space guide"),
    "a plain member sees the workspace-level articles of that workspace"
  );

  // Director-level workspace articles follow the workspace Knowledge page's
  // rule: an admin sees them, a plain member does not.
  const playbook = result.director.find((item) => item.title === "Admin director playbook");
  assert.ok(playbook, "an admin's director knowledge includes the workspace's director articles");
  assert.equal(playbook.level, "director");
  assert.equal(playbook.workspace.id, adminSpace.id);
  assert.ok(
    !result.director.some((item) => item.title === "Member director playbook"),
    "a workspace where the caller is only a member hides its director-level articles"
  );

  // Nothing from a workspace the caller isn't a member of.
  assert.ok(!JSON.stringify(result).includes("Outsider secret"));
  const other = await store.listDashboardKnowledge(outsider);
  assert.ok(other.workspace.some((item) => item.title === "Outsider secret"));
  assert.ok(!JSON.stringify(other).includes("Admin space guide"));

  const memberResult = await store.listDashboardKnowledge(memberOnly);
  assert.ok(memberResult.director.some((item) => item.title === "Member director playbook"));
  assert.ok(!memberResult.director.some((item) => item.title === "Admin director playbook"));
  assert.ok(!JSON.stringify(memberResult).includes("Admin space guide"));

  // An account with no workspaces still gets ApexBuild's articles, split by
  // level.
  const solo = await store.listDashboardKnowledge(noSpaces);
  assert.ok(solo.director.some((item) => item.slug === "apex-agents"));
  assert.ok(solo.workspace.some((item) => item.slug === "apex-connectors"));
  assert.ok(solo.director.every((item) => item.source === "apex" && item.workspace === null));
  assert.ok(solo.workspace.every((item) => item.source === "apex" && item.workspace === null));
});
