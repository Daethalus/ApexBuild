// Agent instructions are optional (protocol/src/agents.ts): an agent can be
// created without them, and an update can clear them. Skipped when the test
// database can't be reached.
//
//   npm run db:test -w app
//   npm run test:agent-instructions -w app
//
// Needs `tsx` (the modules use the app's `@/` imports). Every row created here
// is removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

const store = await import("../src/server/agents-store.ts");
const { getRuntimes } = await import("../src/server/runtimes.ts");
/** @type {typeof import("../src/server/db/index.ts")} */
const dbModule = await import("../src/server/db/index.ts");

const workspaceIds = [];
const userIds = [];

async function owner() {
  const [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Instructions test', ${`instructions-${randomUUID().slice(0, 8)}`})
    returning id`;
  workspaceIds.push(workspace.id);
  const [user] = await sql`
    insert into users (email, name)
    values (${`instructions-${randomUUID()}@example.com`}, 'Ivy Instructions')
    returning id`;
  userIds.push(user.id);
  return { workspaceId: workspace.id, userId: user.id };
}

/** The first runtime/model the catalog offers. */
async function chain() {
  const [runtime] = await getRuntimes();
  return [{ runtime: runtime.id, model: runtime.models[0].id }];
}

after(async () => {
  {
    for (const id of workspaceIds) {
      await sql`delete from agents where workspace_id = ${id}`.catch(() => null);
      await sql`delete from workspaces where id = ${id}`.catch(() => null);
    }
    for (const id of userIds) await sql`delete from users where id = ${id}`.catch(() => null);
  }
  await dbModule.closeDb();
});

test("an agent is created without instructions", async () => {
  const me = await owner();
  const runtimes = await chain();

  const absent = await store.createAgent({ name: "No prompt", role: "manager", runtimes }, me);
  assert.equal(absent.instructions, "");

  const blank = await store.createAgent(
    { name: "Blank prompt", role: "worker", instructions: "  \n ", runtimes },
    me
  );
  assert.equal(blank.instructions, "", "whitespace only is stored as none");

  const [row] = await sql`select instructions from agents where id = ${absent.id}`;
  assert.equal(row.instructions, "");
});

test("an update sets, keeps and clears instructions", async () => {
  const me = await owner();
  const agent = await store.createAgent(
    { name: "Prompted", role: "worker", instructions: "Be terse.", runtimes: await chain() },
    me
  );
  assert.equal(agent.instructions, "Be terse.");

  const renamed = await store.updateAgent(agent.id, { name: "Renamed" }, me);
  assert.equal(renamed.instructions, "Be terse.", "left out: unchanged");

  const cleared = await store.updateAgent(agent.id, { instructions: "" }, me);
  assert.equal(cleared.instructions, "", "empty: cleared");

  const restored = await store.updateAgent(agent.id, { instructions: "  Be kind.  " }, me);
  assert.equal(restored.instructions, "Be kind.");
});

test("instructions must still be a string within the limit", async () => {
  const me = await owner();
  const runtimes = await chain();
  await assert.rejects(
    store.createAgent({ name: "Number", role: "worker", instructions: 42, runtimes }, me),
    { message: "`instructions` must be a string." }
  );
  await assert.rejects(
    store.createAgent(
      { name: "Long", role: "worker", instructions: "x".repeat(50_001), runtimes },
      me
    ),
    /`instructions` is too long/
  );
});
