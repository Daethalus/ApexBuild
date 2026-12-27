// A director session's autonomy level: Ask first by
// default, Automatic approval when chosen, stored on the session and
// announced as an `autonomy-updated` event. Runs against the test database;
// no server is needed.
//
// removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

const { directorEnvironment } = await import("../src/server/agent-environment.ts");
const {
  createDirectorSession,
  deleteDirectorSession,
  getDirectorSession,
  startDirectorRun,
} = await import("../src/server/director-store.ts");
const { listAccountSessions, updateSession } = await import("../src/server/sessions-store.ts");
const { stopSession } = await import("../src/server/subagents.ts");
const { isSessionAutonomy, SESSION_AUTONOMY_LEVELS } = await import("@apex/protocol/sessions");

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
    await sql`delete from workspaces where id = ${id}`.catch(() => null);
  }
  for (const id of userIds) await sql`delete from users where id = ${id}`.catch(() => null);
  if (dbModule) await dbModule.closeDb();
});

async function user(name) {
  const [row] = await sql`
    insert into users (email, name)
    values (${`autonomy-${suffix()}@example.test`}, ${name})
    returning id`;
  userIds.push(row.id);
  return row.id;
}

async function workspaceWith(userId) {
  const [row] = await sql`
    insert into workspaces (name, slug)
    values (${`Autonomy ${suffix()}`}, ${`autonomy-${suffix()}`})
    returning id`;
  workspaceIds.push(row.id);
  await sql`
    insert into workspace_members (workspace_id, user_id, role)
    values (${row.id}, ${userId}, 'admin')`;
  return row.id;
}

test("only the documented autonomy levels are accepted", () => {
  assert.deepEqual(SESSION_AUTONOMY_LEVELS, ["ask_first", "automatic"]);
  assert.equal(isSessionAutonomy("ask_first"), true);
  assert.equal(isSessionAutonomy("automatic"), true);
  for (const value of ["", "ask-first", "auto", "automatic_approval", null, undefined, 1]) {
    assert.equal(isSessionAutonomy(value), false, String(value));
  }
});

test("the director environment follows the session's autonomy level", () => {
  const askFirst = directorEnvironment();
  assert.match(askFirst, /autonomy level is Ask first/);
  assert.match(askFirst, /confirmation code/);
  assert.match(directorEnvironment("ask_first"), /confirmation code/);

  const automatic = directorEnvironment("automatic");
  assert.match(automatic, /autonomy level is Automatic approval/);
  assert.match(automatic, /approved automatically/);
  assert.match(automatic, /without a `confirmation` code/);
  assert.doesNotMatch(automatic, /answers with a confirmation code/);
});

test("director sessions default to Ask first and can be set to Automatic approval", async (t) => {

  const owner = await user("Autonomy owner");
  const anchor = await workspaceWith(owner);

  const created = await createDirectorSession(owner);
  assert.equal(created.autonomy, "ask_first");
  assert.equal((await listAccountSessions(owner, { of: "director" })).find((s) => s.id === created.id)?.autonomy, "ask_first");
  assert.equal((await getDirectorSession(created.id, owner)).autonomy, "ask_first");

  const automatic = await createDirectorSession(owner, "automatic");
  assert.equal(automatic.autonomy, "automatic");
  const listed = await listAccountSessions(owner, { of: "director" });
  assert.equal(listed.find((s) => s.id === automatic.id)?.autonomy, "automatic");

  // Changing an existing session stores it and announces the change.
  assert.equal(await updateSession(created.id, owner, anchor, { autonomy: "automatic" }), "updated");
  assert.equal((await getDirectorSession(created.id, owner)).autonomy, "automatic");
  const events = await sql`
    select event from session_events
    where session_id = ${created.id} and event->>'type' = 'autonomy-updated'
    order by seq`;
  assert.deepEqual(events.map((row) => row.event), [
    { type: "autonomy-updated", autonomy: "automatic" },
  ]);
  // Setting the same level again is a no-op, not another event.
  assert.equal(await updateSession(created.id, owner, anchor, { autonomy: "automatic" }), "updated");
  assert.equal(
    (await sql`select 1 from session_events where session_id = ${created.id} and event->>'type' = 'autonomy-updated'`).length,
    1
  );

  // Another account can't change it, and a workspace session isn't found.
  const stranger = await user("Autonomy stranger");
  assert.equal(await updateSession(created.id, stranger, anchor, { autonomy: "ask_first" }), "not-found");
  assert.equal((await getDirectorSession(created.id, owner)).autonomy, "automatic");
  assert.equal(await updateSession(created.id, stranger, anchor, { pinned: true }), "not-found");
  assert.equal(
    await updateSession(randomUUID(), owner, null, { autonomy: "ask_first" }),
    "not-found"
  );
});

test("a director session works before the user belongs to any workspace", async (t) => {

  const owner = await user("Workspace-less owner");
  const created = await createDirectorSession(owner);

  // No anchor workspace: the account-level session is stored with no workspace.
  const [row] = await sql`
    select workspace_id, kind from sessions where id = ${created.id}`;
  assert.equal(row.workspace_id, null);
  assert.equal(row.kind, "director");

  const detail = await getDirectorSession(created.id, owner);
  assert.equal(detail?.id, created.id);
  assert.equal(detail?.kind, "director");
  assert.deepEqual(detail?.messages, []);
  assert.ok((await listAccountSessions(owner, { of: "director" })).some((session) => session.id === created.id));
  assert.equal(await updateSession(created.id, owner, null, { pinned: true }), "updated");

  // Its runs queue like any director's, and can be stopped without an anchor.
  const run = await startDirectorRun(created.id, { message: "Hello." }, owner);
  assert.equal(run.status, "queued");
  const [runRow] = await sql`
    select assignment->>'role' as role from runs where id = ${run.id}`;
  assert.equal(runRow.role, "director");
  assert.equal(await stopSession(created.id, null, owner), true);
  assert.equal(
    (await sql`select status from runs where id = ${run.id}`)[0].status,
    "cancelled"
  );

  // A stranger cannot read or delete it; the owner can.
  const stranger = await user("Workspace-less stranger");
  assert.equal(await getDirectorSession(created.id, stranger), null);
  assert.equal(await deleteDirectorSession(created.id, stranger), false);
  assert.equal(await deleteDirectorSession(created.id, owner), true);
  assert.equal(await getDirectorSession(created.id, owner), null);
});
