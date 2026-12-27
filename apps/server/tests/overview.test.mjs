// The account landing page's overview: every number is
// scoped to the caller's workspaces, and the recent-session list is the
// caller's own chats and director sessions. Runs the store against the test database; no server
// is needed.
//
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

test("the recent sessions are the caller's chats and director sessions, by last change", async () => {
  const [mine, theirs] = [await user("Recent mine"), await user("Recent theirs")];
  const [space, left] = [await workspace("Recent space"), await workspace("Recent left")];
  await member(space.id, mine);
  await member(space.id, theirs);
  let minute = 0;
  /** Each one older than the one before. */
  const session = async (kind, { userId = mine, workspaceId = space.id, archived = false, lastRun = null } = {}) => {
    const [row] = await sql`
      insert into sessions (workspace_id, user_id, title, kind, last_run, updated_at, archived_at)
      values (${workspaceId}, ${userId}, ${`A ${kind}`}, ${kind}, ${lastRun && sql.json(lastRun)},
        ${Date.now() - ++minute * 60_000}, ${archived ? Date.now() : null})
      returning id`;
    return row.id;
  };
  const anchored = await session("director", { lastRun: { id: "run-1", status: "failed" } });
  const chat = await session("chat");
  // A director session needs no workspace, nor membership of its anchor's.
  const anchorless = await session("director", { workspaceId: null });
  const leftAnchor = await session("director", { workspaceId: left.id });
  await session("chat", { workspaceId: left.id });
  await session("chat", { archived: true });
  await session("director", { archived: true });
  for (const kind of ["task", "subagent", "workflow"]) await session(kind);
  await session("chat", { userId: theirs });
  const own = await session("director", { userId: theirs, workspaceId: null });

  const { recentSessions } = await overview.getPlatformOverview(mine);
  assert.deepEqual(recentSessions.map((s) => s.id), [anchored, chat, anchorless, leftAnchor]);
  assert.deepEqual(
    recentSessions.map((s) => s.workspace),
    [null, { id: space.id, name: space.name, slug: space.slug }, null, null],
    "a director session never says where it is anchored"
  );
  assert.deepEqual(recentSessions.map((s) => s.status), ["failed", "idle", "idle", "idle"]);

  // Without any workspace they are still there.
  await sql`delete from workspace_members where user_id = ${theirs}`;
  const alone = await overview.getPlatformOverview(theirs);
  assert.equal(alone.totals.workspaces, 0);
  assert.deepEqual(alone.recentSessions.map((s) => s.id), [own]);

  for (let i = 0; i < 10; i++) await session("director");
  assert.equal((await overview.getPlatformOverview(mine)).recentSessions.length, 10);
});

test("a director's runs count for its user alone, and in no workspace", async () => {
  const [ada, ben] = [await user("Director Ada"), await user("Director Ben")];
  const shared = await workspace("Director shared");
  await member(shared.id, ada, "admin");
  await member(shared.id, ben, "admin");
  const director = async (userId, workspaceId) => {
    const [row] = await sql`
      insert into sessions (workspace_id, user_id, title, kind) values (${workspaceId}, ${userId}, 'Director', 'director') returning id`;
    return row.id;
  };
  await run(await chatSession(shared.id, ben, "Ben's chat"), "running");
  const anchored = await director(ada, shared.id);
  await run(anchored, "running");
  await run(await director(ada, shared.id), "queued");
  await run(anchored, "failed", { finished: true });
  await run(await director(ada, null), "queued");

  const numbers = async (userId) => {
    const { totals, workspaces } = await overview.getPlatformOverview(userId);
    return {
      totals: [totals.activeRuns, totals.queuedRuns, totals.failedRuns24h],
      workspaces: workspaces.map((space) => [space.activeRuns, space.failedRuns24h]),
    };
  };
  assert.deepEqual(await numbers(ada), { totals: [4, 2, 1], workspaces: [[1, 0]] });
  assert.deepEqual(await numbers(ben), { totals: [1, 0, 0], workspaces: [[1, 0]] });

  // Without a workspace the director still works.
  const alone = await user("Director alone");
  await run(await director(alone, null), "running");
  assert.deepEqual(await numbers(alone), { totals: [1, 0, 0], workspaces: [] });
});
