// An upgrade keeps people's data (docs/architecture.md §5.5): a filled
// database of every earlier version opens with everything in it. A migration
// that adds a required column without filling it, or rebuilds a table and
// forgets a column, fails here.
import { dataDir } from "./helpers/env.ts";
import { databaseAt, dump, fill, insert, migrations, tablesOf } from "./helpers/old-database.ts";

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID, scryptSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";

import { assetDirectory } from "../src/server/assets.ts";
import { Connection } from "../src/server/db/connection.ts";
import { openDatabase } from "../src/server/db/index.ts";
import { migrate } from "../src/server/db/migrate.ts";

/**
 * Tables and columns (`table.column`) a migration removed or rewrote on
 * purpose. Everything else must come through unchanged. Add to it only what a
 * migration's comment explains.
 */
const CHANGED_ON_PURPOSE = new Set<string>([]);

for (const last of migrations.slice(0, -1)) {
  test(`a filled database at ${last} upgrades and keeps every row`, async () => {
    const file = path.join(dataDir, `${last}.db`);
    const old = databaseAt(file, last);
    fill(old);
    const columns = new Map(
      tablesOf(old)
        .filter((table) => !CHANGED_ON_PURPOSE.has(table))
        .map((table) => [
          table,
          old
            .all(`pragma table_info("${table}")`)
            .map((column) => String(column.name))
            .filter((name) => !CHANGED_ON_PURPOSE.has(`${table}.${name}`)),
        ])
    );
    const before = dump(old, columns);
    old.close();

    await openDatabase(file).close();
    const upgraded = new Connection(file);
    const now = dump(upgraded, columns);
    for (const [table, rows] of before) assert.deepEqual(now.get(table), rows, table);
    assert.deepEqual(upgraded.all("pragma foreign_key_check"), []);
    assert.equal(upgraded.all("pragma integrity_check")[0].integrity_check, "ok");

    // The same tables, columns and indexes as a new database has.
    const fresh = databaseAt(path.join(dataDir, `${last}-fresh.db`), migrations.at(-1)!);
    const shape = (connection: Connection) =>
      connection
        .all("select type, name, tbl_name from sqlite_master order by type, name")
        .map((entry) => [entry, entry.type === "table" && connection.all(`pragma table_info("${entry.name}")`)]);
    assert.deepEqual(shape(upgraded), shape(fresh));
    upgraded.close();
    fresh.close();
  });
}

// ---------------------------------------------------------------------------
// 0004: workspaces move from people to organizations
// ---------------------------------------------------------------------------

const BEFORE_ORGANIZATIONS = "0003_external_workers";
const PASSWORD = "test-password-123";
const START = Date.UTC(2026, 10, 1);

const passwordHash = () => {
  const salt = Buffer.from("0123456789abcdef");
  return `scrypt$${salt.toString("base64")}$${scryptSync(PASSWORD, salt, 64).toString("base64")}`;
};

/** Adds rows as the version before organizations wrote them. */
class OldData {
  readonly connection: Connection;
  #clock = START;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.connection = databaseAt(path.join(directory, "apex.db"), BEFORE_ORGANIZATIONS);
  }

  #times() {
    this.#clock += 60_000;
    return { created_at: this.#clock, updated_at: this.#clock };
  }

  account(name: string, email: string, values: Record<string, unknown> = {}) {
    const id = randomUUID();
    insert(this.connection, "users", { id, name, email, password_hash: passwordHash(), ...this.#times(), ...values });
    return { id, email };
  }

  /** A workspace, and in it, for each member: an agent, a chat with an answer, and a task assigned to them. */
  workspace(name: string, members: [{ id: string }, "admin" | "member"][]) {
    const { connection } = this;
    const id = randomUUID();
    const slug = name.toLowerCase().replaceAll(" ", "-");
    const times = this.#times();
    insert(connection, "workspaces", { id, name, slug, next_task_number: members.length + 1, ...times });
    // The first is its creator: their row is as old as the workspace.
    members.forEach(([user, role], i) => {
      const at = i ? this.#times().created_at : times.created_at;
      insert(connection, "workspace_members", { workspace_id: id, user_id: user.id, role, created_at: at });
    });
    members.forEach(([user], i) => {
      const [agent, session, run, task] = [randomUUID(), randomUUID(), `run-${randomUUID()}`, randomUUID()];
      insert(connection, "agents", {
        id: agent,
        workspace_id: id,
        user_id: user.id,
        name: "Manager",
        role: "manager",
        instructions: "Be brief.",
        runtimes: [{ runtime: "scripted", model: "scripted" }],
        is_default: true,
        ...this.#times(),
      });
      const stamps = this.#times();
      const lastRun = { id: run, status: "completed", trigger: "user" };
      insert(connection, "sessions", {
        id: session,
        workspace_id: id,
        user_id: user.id,
        title: `Chat in ${name}`,
        agent_id: agent,
        last_run: lastRun,
        last_seq: 1,
        last_activity_at: stamps.updated_at,
        ...stamps,
      });
      insert(connection, "runs", {
        id: run,
        session_id: session,
        status: "completed",
        assignment: {},
        lease_expires_at: stamps.created_at,
        created_at: stamps.created_at,
        finished_at: stamps.updated_at,
      });
      const text = `The answer in ${name}`;
      insert(connection, "messages", { session_id: session, id: "msg-1", position: 1, role: "user", run_id: run, versions: ["Hello"] });
      insert(connection, "messages", {
        session_id: session,
        id: "msg-2",
        position: 2,
        role: "assistant",
        run_id: run,
        versions: [text],
        blocks: [{ type: "text", id: "text-1", text }],
      });
      insert(connection, "session_events", {
        session_id: session,
        seq: 1,
        at: stamps.created_at,
        run_id: run,
        event: { type: "run-updated", run: lastRun },
      });
      insert(connection, "tasks", {
        id: task,
        workspace_id: id,
        number: i + 1,
        title: `Task ${i + 1} of ${name}`,
        assignee_user_id: user.id,
        ...this.#times(),
      });
      insert(connection, "task_activity", {
        id: randomUUID(),
        task_id: task,
        kind: "comment",
        data: { body: "Still open" },
        actor: { kind: "user", userId: user.id },
        created_at: stamps.created_at,
      });
    });
    return { id, slug, name };
  }
}

const entry = path.join(import.meta.dirname, "../src/index.ts");
const children = new Set<ChildProcess>();
after(() => {
  for (const child of children) child.kill("SIGKILL");
});

/** The server as a process on `directory`: its address, or the code and text it failed with. */
async function startOn(directory: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      APEX_DATA_DIR: directory,
      APEX_PORT: "0",
      APEX_WORKER_SLOTS: "1",
      APEX_ENABLE_SCRIPTED_RUNTIME: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let output = "";
  let errors = "";
  child.stderr!.on("data", (chunk) => (errors += chunk));
  const exited = new Promise<number | null>((resolve) =>
    child.once("close", (code) => {
      children.delete(child);
      resolve(code);
    })
  );
  const url = await Promise.race([
    new Promise<string>((resolve) =>
      child.stdout!.on("data", (chunk) => {
        output += chunk;
        const line = /^APEX_READY (.*)$/m.exec(output);
        if (line) resolve(JSON.parse(line[1]).url);
      })
    ),
    exited.then(() => null),
  ]);
  return {
    url: url!,
    errors: () => errors,
    exited,
    stop: () => {
      child.kill("SIGTERM");
      return exited;
    },
  };
}

type Api = (path: string, options?: { method?: string; body?: unknown; status?: number }) => Promise<any>;

const apiWith =
  (url: string, cookie: string): Api =>
  async (route, { method = "GET", body, status = 200 } = {}) => {
    const response = await fetch(`${url}/api${route}`, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${route}: ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

const cookieOf = (response: Response) => response.headers.getSetCookie()[0].split(";")[0];

async function signIn(url: string, email: string): Promise<Api> {
  const response = await fetch(`${url}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(response.status, 200, `${email} signs in`);
  return apiWith(url, cookieOf(response));
}

/** Uses what is in a workspace from before the upgrade, and goes on working in it. */
async function useWorkspace(api: Api, workspace: { slug: string; name: string }) {
  const base = `/workspaces/${workspace.slug}`;
  const { agents } = await api(`${base}/agents`);
  assert.deepEqual(agents.map((agent: any) => agent.name), ["Manager"]);
  const { sessions } = await api(`${base}/sessions`);
  const old = sessions.find((session: any) => session.title === `Chat in ${workspace.name}`);
  assert.ok(old, `the chat in ${workspace.name}`);
  const read = async () => (await api(`${base}/sessions/${old.id}`)).session.messages;
  assert.deepEqual((await read()).slice(0, 2).map((message: any) => message.versions), [["Hello"], [`The answer in ${workspace.name}`]]);
  const { tasks } = await api(`${base}/tasks`);
  assert.ok(tasks.some((task: any) => task.title === `Task 1 of ${workspace.name}`));

  const { task } = await api(`${base}/tasks`, { method: "POST", body: { title: "After the upgrade" }, status: 201 });
  assert.equal(task.number, tasks.length + 1);
  await api(`${base}/sessions/${old.id}/runs`, { method: "POST", body: { message: "Go on" }, status: 202 });
  for (let i = 0; ; i++) {
    const { session } = await api(`${base}/sessions/${old.id}`);
    if (!session.activeRun) {
      assert.equal(session.lastRun.status, "completed");
      break;
    }
    assert.ok(i < 300, "the run ends");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal((await read()).length, 4);
}

test("0004, server mode: everyone keeps their workspaces, and gets no others", async () => {
  const directory = path.join(dataDir, "server");
  const old = new OldData(directory);
  const ann = old.account("Ann", "ann@example.com", { server_admin: true });
  const ben = old.account("  Ben \n", "ben@example.com");
  const cem = old.account("Cem", "cem@example.com");
  const dora = old.account("", "dora.k@example.com");
  const private_ = old.workspace("Private", [[ann, "admin"]]);
  const notes = old.workspace("Notes", [[ann, "admin"]]);
  const product = old.workspace("Product", [[ann, "admin"], [ben, "member"]]);
  const website = old.workspace("Website", [[ann, "admin"], [ben, "member"]]);
  const swapped = old.workspace("Swapped", [[ben, "admin"], [ann, "member"]]);
  const research = old.workspace("Research", [[ben, "admin"], [cem, "member"], [ann, "member"]]);
  // The app allows neither, but a database could hold them.
  const headless = old.workspace("Headless", [[dora, "member"], [cem, "member"]]);
  const nobodys = old.workspace("Nobodys", []);
  insert(old.connection, "external_workers", { id: "big-one", token_hash: "x".repeat(64), created_at: START });
  const memberships = old.connection.all("select workspace_id, user_id, created_at from workspace_members order by 1, 2");
  old.connection.close();

  let server = await startOn(directory);
  assert.ok(server.url, server.errors());
  const people = { ann, ben, cem, dora };
  const expected = {
    ann: { Private: "admin", Notes: "admin", Product: "admin", Website: "admin", Swapped: "member", Research: "member" },
    ben: { Product: "member", Website: "member", Swapped: "admin", Research: "admin" },
    cem: { Research: "member", Headless: "member" },
    dora: { Headless: "admin" },
  };
  const all = [private_, notes, product, website, swapped, research, headless, nobodys];
  const checkAccess = async () => {
    for (const [who, roles] of Object.entries(expected)) {
      const api = await signIn(server.url, people[who as keyof typeof people].email);
      const { workspaces } = await api("/workspaces");
      assert.deepEqual(Object.fromEntries(workspaces.map((w: any) => [w.name, w.role])), roles, who);
      for (const workspace of all) {
        await api(`/workspaces/${workspace.slug}/tasks`, { status: workspace.name in roles ? 200 : 404 });
      }
    }
  };
  await checkAccess();

  // The organizations: everyone's own, and one for each group of people.
  const as = {
    ann: await signIn(server.url, ann.email),
    ben: await signIn(server.url, ben.email),
    cem: await signIn(server.url, cem.email),
    dora: await signIn(server.url, dora.email),
  };
  const organizationsOf = async (api: Api) => {
    const { organizations } = await api("/organizations");
    return organizations.map((o: any) => [o.name, o.role, o.personal, o.members, o.workspaces]);
  };
  assert.deepEqual(await organizationsOf(as.ann), [
    ["Ann", "admin", true, 1, 2],
    ["Product", "admin", false, 2, 2],
    ["Research", "member", false, 3, 1],
    ["Swapped", "member", false, 2, 1],
  ]);
  assert.deepEqual((await organizationsOf(as.ben))[0], ["Ben", "admin", true, 1, 0]);
  assert.deepEqual(await organizationsOf(as.dora), [
    ["dora.k", "admin", true, 1, 0],
    ["Headless", "admin", false, 2, 1],
  ]);
  const { workers } = await as.ann("/workers");
  assert.equal(workers.find((worker: any) => worker.id === "big-one").organization, null);

  await useWorkspace(as.ann, private_);
  await useWorkspace(as.ben, product);
  await useWorkspace(as.cem, headless);

  // The rows that say who can open what agree with the organizations, so the
  // next change to one takes nobody's access: here, a new member in one.
  const { organizations } = await as.ann("/organizations");
  const team = organizations.find((o: any) => o.name === "Product");
  await as.ann(`/organizations/${team.id}/members`, { method: "POST", body: { userId: cem.id }, status: 201 });
  Object.assign(expected.cem, { Product: "member", Website: "member" });
  await checkAccess();
  const created = await as.ann("/workspaces", { method: "POST", body: { name: "New" }, status: 201 });
  assert.equal(created.workspace.organization.name, "Ann");
  Object.assign(expected.ann, { New: "admin" });

  assert.equal(await server.stop(), 0);
  server = await startOn(directory);
  await checkAccess();
  assert.equal(await server.stop(), 0);

  const upgraded = new Connection(path.join(directory, "apex.db"));
  const kept = new Set(upgraded.all("select workspace_id, user_id, created_at from workspace_members").map((row) => JSON.stringify(row)));
  for (const row of memberships) assert.ok(kept.has(JSON.stringify(row)));
  assert.equal(upgraded.all("select 1 from workspaces where slug = 'nobodys'").length, 1);
  upgraded.close();
});

test("0004, local mode: the owner goes on with their workspaces", async () => {
  const directory = path.join(dataDir, "local");
  const old = new OldData(directory);
  const owner = old.account("Olga", "owner@localhost", { server_admin: true, password_hash: null });
  const first = old.workspace("First", [[owner, "admin"]]);
  const second = old.workspace("Second", [[owner, "admin"]]);
  old.connection.close();

  const server = await startOn(directory, { APEX_MODE: "local", APEX_LAUNCH_TOKEN: "launch-token" });
  assert.ok(server.url, server.errors());
  const response = await fetch(`${server.url}/api/auth/local?token=launch-token`, { redirect: "manual" });
  const api = apiWith(server.url, cookieOf(response));
  assert.equal((await api("/auth/me")).user.id, owner.id);
  const { workspaces } = await api("/workspaces");
  assert.deepEqual(workspaces.map((w: any) => [w.name, w.role, w.organization.name]).sort(), [
    ["First", "admin", "Olga"],
    ["Second", "admin", "Olga"],
  ]);
  await useWorkspace(api, first);
  await useWorkspace(api, second);
  assert.equal(await server.stop(), 0);
});

test("a migration that fails leaves the database as it was and says so once", async () => {
  const directory = path.join(dataDir, "failing");
  const file = path.join(directory, "apex.db");
  const old = new OldData(directory);
  const ann = old.account("Ann", "ann@example.com", { server_admin: true });
  const workspace = old.workspace("Kept", [[ann, "admin"]]);
  // In the way of 0004, after its first statements.
  old.connection.exec("create table organizations (note text)");
  const before = dump(old.connection);
  const schemaOf = (connection: Connection) => connection.all("select * from sqlite_master order by name");
  const schemaBefore = schemaOf(old.connection);
  old.connection.close();

  const failed = await startOn(directory);
  assert.equal(await failed.exited, 1);
  assert.equal(
    failed.errors().trim(),
    "ApexBuild couldn't start: The database couldn't be upgraded to this version (migration 0004_organizations). " +
      "Nothing in it was changed, so the version used before still opens it. " +
      "Reason: table `organizations` already exists"
  );
  const connection = new Connection(file);
  assert.deepEqual(dump(connection), before);
  assert.deepEqual(schemaOf(connection), schemaBefore);

  // Also when it only turns out at the end that rows don't fit together.
  connection.exec("drop table organizations; pragma foreign_keys = off");
  insert(connection, "auth_sessions", { id: "s", user_id: "nobody", token_hash: "t", expires_at: 1, created_at: 1, last_used_at: 1 });
  assert.throws(() => migrate(connection, assetDirectory("drizzle")), /Nothing in it was changed.*1 rows without the row/);
  assert.equal(connection.all("select 1 from pragma_table_list where name = 'organizations'").length, 0);
  connection.exec("delete from auth_sessions where id = 's'");
  connection.close();

  const server = await startOn(directory);
  assert.ok(server.url, server.errors());
  await useWorkspace(await signIn(server.url, ann.email), workspace);
  assert.equal(await server.stop(), 0);
});
