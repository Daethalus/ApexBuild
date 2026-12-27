// The startup step of the user-ownership migration (docs/user-ownership.md
// §6.4): each workspace's model secrets are re-encrypted for its owner. Runs
// against the test database (`npm run db:test -w app`), no server needed.
//
//   npm run test:user-ownership -w app
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

const store = await import("../src/server/model-secrets-store.ts");
const { encryptSecret } = await import("../src/server/secrets.ts");
const dbModule = await import("../src/server/db/index.ts");

const userIds = [];
const workspaceIds = [];

async function user(name, createdAt = "2025-01-01") {
  const [row] = await sql`
    insert into users (email, name, created_at)
    values (${`owner-${randomUUID()}@example.com`}, ${name}, ${createdAt})
    returning id`;
  userIds.push(row.id);
  return row.id;
}

/** A workspace created at `createdAt`, with `members` as [userId, role, joinedAt]. */
async function workspace(createdAt, members) {
  const [row] = await sql`
    insert into workspaces (name, slug, created_at)
    values ('Owners', ${`owners-${randomUUID().slice(0, 8)}`}, ${createdAt})
    returning id`;
  workspaceIds.push(row.id);
  for (const [userId, role, joinedAt] of members) {
    await sql`
      insert into workspace_members (workspace_id, user_id, role, created_at)
      values (${row.id}, ${userId}, ${role}, ${joinedAt})`;
  }
  return row.id;
}

/** A workspace model secret as the old release stored it. */
async function workspaceSecret(workspaceId, name, value, updatedAt = "2026-01-01") {
  const ciphertext =
    value === null ? "v1:not-a-ciphertext" : encryptSecret(value, `model_secrets:${workspaceId}:${name}`);
  await sql`
    insert into model_secrets (workspace_id, name, value_ciphertext, value_hint, updated_at)
    values (${workspaceId}, ${name}, ${ciphertext}, 'hint', ${updatedAt})`;
}

const secretsOf = (userId) => dbModule.db().transaction((tx) => store.loadUserModelSecrets(tx, userId));

test("workspace model secrets move to each workspace's owner", async () => {
  const creator = await user("Creator");
  const laterAdmin = await user("Later admin", "2024-01-01");
  const member = await user("Member", "2023-01-01");
  const demoted = await user("Demoted creator");
  const oldestAdmin = await user("Oldest admin");

  // The creator is still an admin: they own it, though another admin's
  // account is older.
  const first = await workspace("2026-02-01", [
    [creator, "admin", "2026-02-01"],
    [laterAdmin, "admin", "2026-02-02"],
    [member, "member", "2026-02-03"],
  ]);
  // A second workspace of the same creator, with a newer value of the same key.
  const second = await workspace("2026-03-01", [[creator, "admin", "2026-03-01"]]);
  // The creator was demoted: the oldest admin owns it.
  const third = await workspace("2026-04-01", [
    [demoted, "member", "2026-04-01"],
    [oldestAdmin, "admin", "2026-04-02"],
    [laterAdmin, "admin", "2026-04-03"],
  ]);
  // Nobody is left to own it.
  const orphan = await workspace("2026-05-01", []);

  await workspaceSecret(first, "ANTHROPIC_API_KEY", "sk-ant-api03-first", "2026-06-01");
  await workspaceSecret(second, "ANTHROPIC_API_KEY", "sk-ant-api03-second", "2026-07-01");
  await workspaceSecret(first, "OPENAI_API_KEY", "sk-workspace-openai");
  await workspaceSecret(first, "OPENCODE_API_KEY", null);
  await workspaceSecret(third, "OPENAI_API_KEY", "sk-third");
  await workspaceSecret(orphan, "OPENAI_API_KEY", "sk-orphan");
  // The creator's own secret of the same name wins over the workspace's.
  await store.setUserModelSecret(creator, "OPENAI_API_KEY", { value: "sk-personal" });

  const result = await store.migrateWorkspaceModelSecrets();
  assert.ok(result.copied >= 2, JSON.stringify(result));
  assert.ok(result.skipped >= 1, JSON.stringify(result));

  // The newest value of the creator's workspaces, and their own OpenAI key.
  assert.deepEqual(await secretsOf(creator), {
    ANTHROPIC_API_KEY: "sk-ant-api03-second",
    OPENAI_API_KEY: "sk-personal",
  });
  assert.deepEqual(await secretsOf(oldestAdmin), { OPENAI_API_KEY: "sk-third" });
  for (const nobody of [laterAdmin, member, demoted]) {
    assert.deepEqual(await secretsOf(nobody), {}, "only owners receive secrets");
  }

  // Copied and orphaned rows are stamped; the unreadable one waits.
  const rows = await sql`
    select workspace_id, name, migrated_at from model_secrets
    where workspace_id in ${sql([first, second, third, orphan])}`;
  const stamped = (workspaceId, name) =>
    rows.find((row) => row.workspace_id === workspaceId && row.name === name).migrated_at !== null;
  assert.equal(stamped(first, "ANTHROPIC_API_KEY"), true);
  assert.equal(stamped(second, "ANTHROPIC_API_KEY"), true);
  assert.equal(stamped(first, "OPENAI_API_KEY"), true);
  assert.equal(stamped(third, "OPENAI_API_KEY"), true);
  assert.equal(stamped(orphan, "OPENAI_API_KEY"), true);
  assert.equal(stamped(first, "OPENCODE_API_KEY"), false);

  // Running it again only retries what it couldn't read, and changes nothing.
  const again = await store.migrateWorkspaceModelSecrets();
  assert.equal(again.copied, 0);
  assert.ok(again.skipped >= 1);
  assert.deepEqual(await secretsOf(creator), {
    ANTHROPIC_API_KEY: "sk-ant-api03-second",
    OPENAI_API_KEY: "sk-personal",
  });
});

after(async () => {
  if (workspaceIds.length) {
    // model_secrets go with their workspace.
    await sql`delete from workspaces where id in ${sql(workspaceIds)}`;
  }
  if (userIds.length) await sql`delete from users where id in ${sql(userIds)}`;
  await dbModule.closeDb();
});
