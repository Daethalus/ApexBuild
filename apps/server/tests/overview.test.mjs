// The account landing page's overview (docs/directors.md §7): every number is
// scoped to the caller's workspaces, and the recent-session list is the
// caller's own chats only. Runs the store against the test database; no server
// is needed.
//
//   npm run db:test -w app
//   npm run test:overview -w app
//
// Skipped when the test database can't be reached. Every row created here is
// removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

const overview = await import("../src/server/overview-store.ts");

/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
const userIds = [];
const workspaceIds = [];

const suffix = () => randomUUID().slice(0, 8);

before(async () => {
  dbModule = await import("../src/server/db/index.ts");
});

after(async () => {
  for (const id of workspaceIds) {
    await sql`delete from inbox_items where workspace_id = ${id}`.catch(() => null);
    await sql`delete from escalations where workspace_id = ${id}`.catch(() => null);
    await sql`delete from run_issues where workspace_id = ${id}`.catch(() => null);
    await sql`delete from runs where session_id in (select id from sessions where workspace_id = ${id})`.catch(() => null);
    await sql`delete from sessions where workspace_id = ${id}`.catch(() => null);
    await sql`delete from tasks where workspace_id = ${id}`.catch(() => null);
    await sql`delete from workspace_members where workspace_id = ${id}`.catch(() => null);
    await sql`delete from workspaces where id = ${id}`.catch(() => null);
  }
  for (const id of userIds) await sql`delete from users where id = ${id}`.catch(() => null);
  if (dbModule) await dbModule.closeDb();
});

async function user(name) {
  const [row] = await sql`
    insert into users (email, name)
    values (${`overview-${suffix()}@example.test`}, ${name})
    returning id`;
  userIds.push(row.id);
  return row.id;
}

async function workspace(name) {
  const [row] = await sql`
    insert into workspaces (name, slug)
    values (${name}, ${`overview-${suffix()}`})
    returning id, name, slug`;
  workspaceIds.push(row.id);
  return row;
}

async function member(workspaceId, userId, role = "member") {
  await sql`
    insert into workspace_members (workspace_id, user_id, role)
    values (${workspaceId}, ${userId}, ${role})`;
}

async function chatSession(workspaceId, userId, title) {
  const [row] = await sql`
    insert into sessions (workspace_id, user_id, title, kind)
    values (${workspaceId}, ${userId}, ${title}, 'chat')
    returning id`;
  return row.id;
}

async function run(sessionId, status, { error = null, finished = false } = {}) {
  const id = `run-${randomUUID()}`;
  await sql`
    insert into runs (id, session_id, status, error, assignment, lease_expires_at, finished_at)
    values (
      ${id}, ${sessionId}, ${status}, ${error}, '{}',
      now() + (60 * 1000), ${finished ? sql`now()` : null}
    )`;
  return id;
}

async function task(workspaceId, number, status) {
  await sql`
    insert into tasks (workspace_id, number, title, status)
    values (${workspaceId}, ${number}, ${`Overview task ${number}`}, ${status})`;
}

async function inbox(workspaceId, userId, title, { unread = true } = {}) {
  await sql`
    insert into inbox_items (workspace_id, user_id, kind, title, sender, unread)
    values (${workspaceId}, ${userId}, 'failure', ${title}, 'Watchdog', ${unread})`;
}

test("the overview only counts the caller's workspaces and chats", async (t) => {

  const mine = await user("Overview mine");
  const theirs = await user("Overview theirs");
  const mySpace = await workspace("Overview mine space");
  const theirSpace = await workspace("Overview theirs space");
  await member(mySpace.id, mine, "admin");
  await member(theirSpace.id, theirs, "admin");

  const myChat = await chatSession(mySpace.id, mine, "My chat");
  const theirChat = await chatSession(theirSpace.id, theirs, "Their chat");
  await run(myChat, "queued");
  await run(myChat, "failed", { error: "boom", finished: true });
  await run(theirChat, "failed", { error: "other", finished: true });
  await task(mySpace.id, 1, "in_review");
  await task(mySpace.id, 2, "todo");
  await task(theirSpace.id, 1, "done");
  await inbox(mySpace.id, mine, "Mine");
  await inbox(theirSpace.id, theirs, "Theirs");
  // A second member's unarchived chat in my workspace: the workspace-wide
  // session count includes it, the recent list (the caller's own) does not.
  const teammate = await user("Overview teammate");
  await member(mySpace.id, teammate, "member");
  await chatSession(mySpace.id, teammate, "Teammate chat");
  await inbox(mySpace.id, teammate, "Teammate inbox");

  const result = await overview.getPlatformOverview(mine);
  assert.equal(result.totals.workspaces, 1);
  assert.equal(result.totals.activeRuns, 1);
  assert.equal(result.totals.queuedRuns, 1);
  assert.equal(result.totals.failedRuns24h, 1);
  assert.equal(result.totals.unreadInbox, 1);
  assert.equal(result.totals.tasksInReview, 1);

  const [space] = result.workspaces;
  assert.equal(space.id, mySpace.id);
  assert.equal(space.role, "admin");
  assert.equal(space.sessions, 2, "both chats in my workspace, all members'");
  assert.equal(space.activeRuns, 1);
  assert.equal(space.failedRuns24h, 1);
  assert.equal(space.tasks.in_review, 1);
  assert.equal(space.tasks.todo, 1);
  assert.equal(space.unreadInbox, 1, "only my inbox item, not the teammate's");

  assert.deepEqual(result.recentSessions.map((s) => s.id), [myChat]);
  assert.equal(result.recentSessions[0].workspace.id, mySpace.id);
  assert.equal(result.escalations.length, 0);

  const other = await overview.getPlatformOverview(theirs);
  assert.equal(other.totals.workspaces, 1);
  assert.equal(other.workspaces[0].id, theirSpace.id);
  assert.deepEqual(other.recentSessions.map((s) => s.id), [theirChat]);
  assert.equal(other.totals.unreadInbox, 1);
});
