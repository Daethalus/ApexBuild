// The user git access migration (drizzle/0068_user_git_access.sql,
// docs/user-git-access.md §7): workspace credentials, GitHub connections and
// commit authors move to each workspace's owner. It builds a scratch database
// next to the test database, applies the migrations before 0068, writes what
// the old release stored, then applies 0068 (twice: it must be idempotent).
// Needs the Postgres of `npm run db:test -w app`, no server.
//
//   npm run test:user-git-access -w app
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";


const MIGRATION = "0068_user_git_access";
const migrations = fileURLToPath(new URL("../drizzle", import.meta.url));

const scratchName = `apex_git_access_test_${randomUUID().slice(0, 8)}`;
const adminUrl = new URL(TEST_DATABASE_URL);
adminUrl.pathname = "/postgres";
const scratchUrl = new URL(TEST_DATABASE_URL);
scratchUrl.pathname = `/${scratchName}`;

const admin = postgres(adminUrl.href, { max: 1, connect_timeout: 3, onnotice: () => {} });

let sql;
const cleanups = [];
after(async () => {
  await sql?.end();
  for (const cleanup of cleanups.reverse()) await cleanup();
  await admin.end();
});

/** The migrations folder with its journal cut before `tag`. */
async function migrationsBefore(tag) {
  const dir = await mkdtemp(join(tmpdir(), "apex-migrations-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(migrations, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  const at = journal.entries.findIndex((entry) => entry.tag === tag);
  assert.ok(at > 0, `${tag} is in the journal`);
  journal.entries = journal.entries.slice(0, at);
  await writeFile(journalPath, JSON.stringify(journal));
  return dir;
}

/** The statements of one migration file, as drizzle splits them. */
async function statementsOf(tag) {
  const text = await readFile(join(migrations, `${tag}.sql`), "utf8");
  return text.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
}

async function user(name, createdAt = "2025-01-01") {
  const [row] = await sql`
    insert into users (email, name, created_at)
    values (${`${name.toLowerCase().replace(/\W+/g, "-")}-${randomUUID().slice(0, 6)}@example.com`}, ${name}, ${createdAt})
    returning id`;
  return row.id;
}

/** A workspace created at `createdAt`, with `members` as [userId, role, joinedAt]. */
async function workspace(slug, createdAt, members, author = null) {
  const [row] = await sql`
    insert into workspaces (name, slug, created_at, updated_at, git_author_name, git_author_email)
    values (${slug}, ${slug}, ${createdAt}, ${author?.updatedAt ?? createdAt},
      ${author?.name ?? ""}, ${author?.email ?? ""})
    returning id`;
  for (const [userId, role, joinedAt] of members) {
    await sql`
      insert into workspace_members (workspace_id, user_id, role, created_at)
      values (${row.id}, ${userId}, ${role}, ${joinedAt})`;
  }
  return row.id;
}

async function token(workspaceId, name, createdAt = "2026-01-01") {
  const [row] = await sql`
    insert into git_credentials (workspace_id, name, host, username, token_ciphertext, token_hint, created_at)
    values (${workspaceId}, ${name}, 'github.com', 'x-access-token', 'v1:sealed', '…abcd', ${createdAt})
    returning id`;
  return row.id;
}

async function connection(workspaceId, installationId, createdAt) {
  const [row] = await sql`
    insert into git_credentials (workspace_id, name, host, username, kind, created_at)
    values (${workspaceId}, 'GitHub (acme)', 'github.com', 'x-access-token', 'github-app', ${createdAt})
    returning id`;
  await sql`
    insert into github_installations
      (credential_id, workspace_id, installation_id, account_login, account_type, repository_selection, created_at)
    values (${row.id}, ${workspaceId}, ${installationId}, 'acme', 'Organization', 'all', ${createdAt})`;
  return row.id;
}

async function repository(workspaceId, name, credentialId) {
  const [row] = await sql`
    insert into repositories (workspace_id, name, url, default_branch, credential_id)
    values (${workspaceId}, ${name}, ${`https://github.com/acme/${name}.git`}, 'main', ${credentialId})
    returning id`;
  return row.id;
}

test("0068 moves workspace git access to each workspace's owner", async () => {
  await admin`create database ${admin(scratchName)}`;
  cleanups.push(() => admin`drop database if exists ${admin(scratchName)} with (force)`);
  sql = postgres(scratchUrl.href, { max: 1, onnotice: () => {} });
  await migrate(drizzle({ client: sql }), { migrationsFolder: await migrationsBefore(MIGRATION) });

  const creator = await user("Creator");
  const laterAdmin = await user("Later admin", "2024-01-01");
  const member = await user("Member", "2023-01-01");
  const demoted = await user("Demoted creator");
  const oldestAdmin = await user("Oldest admin");
  const alreadySet = await user("Has an author");

  // The creator is still an admin: they own it, though another admin's
  // account is older. Its author is the older of the creator's two.
  const first = await workspace(
    "first",
    "2026-02-01",
    [
      [creator, "admin", "2026-02-01"],
      [laterAdmin, "admin", "2026-02-02"],
      [member, "member", "2026-02-03"],
    ],
    { name: "Old bot", email: "old@example.com", updatedAt: "2026-02-10" }
  );
  // A second workspace of the creator's, changed later, with the same token
  // name and the same GitHub installation connected again.
  const second = await workspace(
    "second",
    "2026-03-01",
    [[creator, "admin", "2026-03-01"]],
    { name: "New bot", email: "new@example.com", updatedAt: "2026-03-10" }
  );
  // The creator was demoted: the oldest admin owns it.
  const third = await workspace("third", "2026-04-01", [
    [demoted, "member", "2026-04-01"],
    [laterAdmin, "admin", "2026-04-03"],
    [oldestAdmin, "admin", "2026-04-02"],
  ]);
  // No admin at all: its oldest member owns it.
  const fourth = await workspace("fourth", "2026-05-01", [
    [member, "member", "2026-05-02"],
    [demoted, "member", "2026-05-03"],
  ]);
  // Another owner, with a commit author of their workspace's.
  const fifth = await workspace(
    "fifth",
    "2026-06-01",
    [[alreadySet, "admin", "2026-06-01"]],
    { name: "Workspace bot", email: "ws@example.com" }
  );
  // A workspace nobody is a member of anymore: its credential stays ownerless.
  const orphan = await workspace("orphan", "2026-07-01", []);

  const firstToken = await token(first, "Deploy token", "2026-02-01");
  const secondToken = await token(second, "deploy TOKEN", "2026-03-01");
  const firstApp = await connection(first, 42, "2026-02-05");
  const secondApp = await connection(second, 42, "2026-03-05");
  const thirdToken = await token(third, "Deploy token");
  const fourthToken = await token(fourth, "Fourth token");
  const orphanToken = await token(orphan, "Orphan token");
  await token(fifth, "Fifth token");

  const web = await repository(first, "web", firstToken);
  const api = await repository(first, "api", firstApp);
  const docs = await repository(first, "docs", null);
  const mobile = await repository(second, "mobile", secondApp);
  const cli = await repository(second, "cli", secondToken);
  const infra = await repository(third, "infra", thirdToken);
  const site = await repository(fourth, "site", fourthToken);
  const lost = await repository(orphan, "lost", orphanToken);

  for (const statement of await statementsOf(MIGRATION)) await sql.unsafe(statement);

  const credentials = await sql`select id, user_id, name, workspace_id from git_credentials`;
  const byId = new Map(credentials.map((row) => [row.id, row]));

  // Tokens: the owner of each workspace.
  assert.equal(byId.get(firstToken).user_id, creator);
  assert.equal(byId.get(secondToken).user_id, creator);
  assert.equal(byId.get(thirdToken).user_id, oldestAdmin);
  assert.equal(byId.get(fourthToken).user_id, member);
  assert.equal(byId.get(orphanToken).user_id, null, "no member left: no owner");
  // workspace_id is kept for the contract release.
  assert.equal(byId.get(secondToken).workspace_id, second);

  // Names clash per owner, case-insensitively: the later one gets its
  // workspace's slug. Another owner's same name is left alone.
  assert.equal(byId.get(firstToken).name, "Deploy token");
  assert.equal(byId.get(secondToken).name, "deploy TOKEN (second)");
  assert.equal(byId.get(thirdToken).name, "Deploy token");

  // The creator connected installation 42 twice: the older connection stays,
  // the other goes, and its repository uses the one kept.
  assert.ok(byId.has(firstApp));
  assert.ok(!byId.has(secondApp));
  const installations = await sql`select credential_id, user_id from github_installations`;
  assert.deepEqual(installations.map((row) => ({ ...row })), [{ credential_id: firstApp, user_id: creator }]);
  const [{ credential_id: mobileCredential }] = await sql`select credential_id from repositories where id = ${mobile}`;
  assert.equal(mobileCredential, firstApp);

  // Each repository's credential is its owner's access to it.
  const access = await sql`select repository_id, user_id, credential_id from repository_access`;
  const accessOf = new Map(access.map((row) => [row.repository_id, row]));
  assert.deepEqual({ ...accessOf.get(web) }, { repository_id: web, user_id: creator, credential_id: firstToken });
  assert.deepEqual({ ...accessOf.get(api) }, { repository_id: api, user_id: creator, credential_id: firstApp });
  assert.deepEqual({ ...accessOf.get(mobile) }, { repository_id: mobile, user_id: creator, credential_id: firstApp });
  assert.deepEqual({ ...accessOf.get(cli) }, { repository_id: cli, user_id: creator, credential_id: secondToken });
  assert.deepEqual({ ...accessOf.get(infra) }, { repository_id: infra, user_id: oldestAdmin, credential_id: thirdToken });
  assert.deepEqual({ ...accessOf.get(site) }, { repository_id: site, user_id: member, credential_id: fourthToken });
  assert.ok(!accessOf.has(docs), "a public repository has no access row");
  assert.ok(!accessOf.has(lost), "an ownerless credential gives nobody access");
  assert.equal(access.length, 6);

  // Public: the repositories added without a credential.
  const publicRows = await sql`select id from repositories where public`;
  assert.deepEqual(publicRows.map((row) => row.id), [docs]);

  // Commit authors: the owner's most recently changed workspace that set one.
  const authors = await sql`select id, git_author_name, git_author_email from users`;
  const authorOf = new Map(authors.map((row) => [row.id, [row.git_author_name, row.git_author_email]]));
  assert.deepEqual(authorOf.get(creator), ["New bot", "new@example.com"]);
  assert.deepEqual(authorOf.get(laterAdmin), ["", ""], "not an owner: nothing copied");
  assert.deepEqual(authorOf.get(alreadySet), ["Workspace bot", "ws@example.com"]);

  // Running it again changes nothing, and an author someone set since stays.
  await sql`update users set git_author_name = 'Mine', git_author_email = 'me@example.com' where id = ${alreadySet}`;
  const snapshot = async () => ({
    credentials: await sql`select id, user_id, name from git_credentials order by id`,
    installations: await sql`select credential_id, user_id from github_installations order by credential_id`,
    access: await sql`select repository_id, user_id, credential_id from repository_access order by repository_id`,
    repositories: await sql`select id, credential_id, public from repositories order by id`,
    users: await sql`select id, git_author_name, git_author_email from users order by id`,
  });
  const before = await snapshot();
  // The backfills, without the schema changes around them.
  const idempotent = (await statementsOf(MIGRATION))
    .map((statement) => statement.replace(/^(--.*\n)+/, ""))
    .filter((statement) => /^(WITH|UPDATE|INSERT|DELETE)\b/.test(statement));
  assert.equal(idempotent.length, 9);
  for (const statement of idempotent) await sql.unsafe(statement);
  assert.deepEqual(await snapshot(), before);
  const [mine] = await sql`select git_author_name from users where id = ${alreadySet}`;
  assert.equal(mine.git_author_name, "Mine");

  // Deleting the workspace a credential came from leaves it with its owner:
  // only that workspace's repositories, and the access to them, go.
  await sql`delete from workspaces where id = ${second}`;
  const [kept] = await sql`select user_id, workspace_id from git_credentials where id = ${secondToken}`;
  assert.deepEqual({ ...kept }, { user_id: creator, workspace_id: null });
  assert.equal((await sql`select 1 from repository_access where repository_id = ${cli}`).length, 0);
  await sql`delete from workspaces where id = ${first}`;
  const [app] = await sql`select workspace_id, user_id from github_installations where credential_id = ${firstApp}`;
  assert.deepEqual({ ...app }, { workspace_id: null, user_id: creator });

  // The unique indexes hold: one name and one connection per person.
  await assert.rejects(
    sql`insert into git_credentials (user_id, name, host, username, token_ciphertext, token_hint) values (${creator}, 'DEPLOY token', 'github.com', 'x', 'v1:sealed', '…abcd')`,
    /git_credentials_owner_name_idx/
  );
});
