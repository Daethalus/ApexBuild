// The importer of ApexAgent's data (scripts/import-apexagent): what it changes on the
// way, what it leaves out, and that it stops at whatever it doesn't expect.
import { dataDir } from "./helpers/env.ts";

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import { importApexAgent } from "../scripts/import-apexagent/import.ts";
import { Connection } from "../src/server/db/connection.ts";
import { decryptSecret, encryptSecret } from "../src/server/secrets.ts";

process.env.APEX_SECRETS_KEY = randomBytes(32).toString("base64");

const USER = "11111111-1111-4111-8111-111111111111";
const ORGANIZATION = "22222222-2222-4222-8222-222222222222";
const WORKSPACE = "33333333-3333-4333-8333-333333333333";
const CHAT = "44444444-4444-4444-8444-444444444444";
const DEPLOY = "55555555-5555-4555-8555-555555555555";
const T = 1_790_000_000_000;

type Row = Record<string, string | number | null>;

const run = (id: string, minute: number, cost: string | null, resumes?: string, more: Row = {}): Row => ({
  id,
  session_id: CHAT,
  status: "completed",
  error: null,
  token_hash: null,
  attached: 1,
  worker_id: "old",
  dispatch_attempts: 1,
  claimed_at: T + minute * 60_000 + 5,
  sandbox_id: null,
  isolation: "vm",
  worker_seq: 9,
  cancel_requested: 0,
  lease_expires_at: T,
  created_at: T + minute * 60_000,
  finished_at: T + minute * 60_000 + 30_000,
  trigger: "user",
  parent_run_id: null,
  last_contact_at: null,
  sandbox_seen_at: null,
  runner_health: null,
  workspace_state: '{"clean": true}',
  assignment: JSON.stringify({ agent: { id: "a", name: "Manager" }, history: [], ...(resumes && { resume: { runId: resumes } }) }),
  environment_variables_ciphertext: "",
  sandbox: 1,
  image_version_id: null,
  _agent:
    cost &&
    JSON.stringify({ name: "Manager", model: "Opus", runtime: "Claude", stats: { cost, tokens: "1.0k", elapsed: "1s" } }),
  ...more,
});

const message = (id: string, position: number, role: string, times: Row): Row => ({
  session_id: CHAT,
  id,
  position,
  role,
  run_id: null,
  versions: JSON.stringify([`C:\\temp "${id}"\n\ttwo`]),
  blocks: null,
  reasoning: null,
  tools: null,
  sources: null,
  streaming: 0,
  kind: null,
  report: null,
  attachments: null,
  _added_at: null,
  _queued_at: null,
  _finished_at: null,
  ...times,
});

const session = (id: string, kind: string): Row => ({
  id,
  workspace_id: WORKSPACE,
  user_id: USER,
  title: "Größe 👍",
  created_at: T,
  updated_at: T,
  last_activity_at: T,
  agent: JSON.stringify({ manager: { name: "Manager", model: "Opus", status: "completed", step: "", stats: { cost: "$9", tokens: "—" } } }),
  active_run: null,
  last_run: null,
  agent_id: null,
  last_seq: 70,
  kind,
  parent_session_id: null,
  auto_wakes: 0,
  archived_at: null,
  pinned_at: null,
  autonomy: "ask_first",
  task_id: null,
  preview_public: 0,
});

const workspace = (id: string, slug: string, organization: string | null): Row => ({
  id,
  organization_id: organization,
  name: slug,
  slug,
  description: "",
  next_task_number: 1,
  auto_merge: 0,
  created_at: T,
  updated_at: T,
  git_author_name: "",
  git_author_email: "",
});

const inboxItem = (id: string, about: string): Row => ({
  id,
  workspace_id: WORKSPACE,
  user_id: USER,
  kind: "done",
  title: "Done",
  sender: "Manager",
  preview: "",
  body: "",
  unread: 1,
  archived: 0,
  archived_at: null,
  session_id: about,
  actions: null,
  created_at: T,
  updated_at: T,
});

/** ApexAgent's data as `export.sql` writes it. */
const data = (): Record<string, Row[]> => ({
  users: [
    {
      id: USER,
      email: "ada@example.com",
      name: "Ada",
      password_hash: "scrypt$x$y",
      avatar_url: null,
      server_admin: 1,
      git_author_name: "",
      git_author_email: "",
      created_at: T,
      updated_at: T,
    },
  ],
  organizations: [{ id: ORGANIZATION, name: "Ada", personal_user_id: USER, created_at: T, updated_at: T }],
  workspaces: [workspace(WORKSPACE, "game", ORGANIZATION), workspace("66666666-6666-4666-8666-666666666666", "empty", null)],
  account_model_secrets: [
    {
      user_id: USER,
      name: "CLAUDE_CODE_OAUTH_TOKEN",
      value_ciphertext: encryptSecret("sk-secret", `account_model_secrets:${USER}:CLAUDE_CODE_OAUTH_TOKEN`),
      value_hint: "cret",
      created_at: T,
      updated_at: T,
    },
  ],
  sessions: [session(CHAT, "chat"), session(DEPLOY, "deploy")],
  runs: [
    run("r1", 1, "$1.0000"),
    run("r2", 2, "$3.5000", "r1"),
    // Stopped before it said what it cost: the next one's includes it.
    run("r3", 3, "—", "r2"),
    run("r4", 4, "$4.0000", "r3"),
    run("r5", 5, "$0.2500"),
    run("r6", 6, null, undefined, { session_id: DEPLOY }),
  ],
  messages: [
    message("m1", 1, "user", { _added_at: T + 60_001, _queued_at: T + 60_000 }),
    message("m2", 3, "assistant", { _added_at: T + 60_010, _finished_at: T + 90_000 }),
    message("m3", 9, "user", {}),
  ],
  inbox_items: [
    inboxItem("77777777-7777-4777-8777-777777777777", CHAT),
    inboxItem("88888888-8888-4888-8888-888888888888", DEPLOY),
  ],
  files: [
    {
      id: "99999999-9999-4999-8999-999999999999",
      workspace_id: WORKSPACE,
      session_id: CHAT,
      message_id: "m1",
      run_id: null,
      name: "a.txt",
      content_type: "text/plain",
      size: 5,
      storage_key: `${WORKSPACE}/${CHAT}/file`,
      created_at: T,
    },
  ],
});

function lines(tables: Record<string, Row[]>, counts: Record<string, number> = {}): string[] {
  const line = (table: string, row: unknown) => `${table}\t${JSON.stringify(row).replaceAll("\\", "\\\\")}`;
  return [
    ...Object.entries(tables).map(([table, [row]]) =>
      line("_columns", { table, columns: Object.keys(row).filter((column) => !column.startsWith("_")) })
    ),
    ...Object.entries({ ...Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.length])), ...counts }).map(
      ([table, rows]) => line("_count", { table, rows })
    ),
    ...Object.entries(tables).flatMap(([table, rows]) => rows.map((row) => line(table, row))),
    line("_end", {}),
  ];
}

function filesFolder(content = "hello"): string {
  const folder = mkdtempSync(path.join(dataDir, "files-"));
  mkdirSync(path.join(folder, WORKSPACE, CHAT), { recursive: true });
  writeFileSync(path.join(folder, WORKSPACE, CHAT, "file"), content);
  return folder;
}

const target = () => path.join(mkdtempSync(path.join(dataDir, "import-")), "data");
const source = (list: string[]) => Readable.from(list.map((line) => `${line}\n`));

test("everything has its place in the new database", async () => {
  const folder = target();
  const report = await importApexAgent({
    source: source(lines(data(), { session_events: 12, deploys: 0 })),
    data: folder,
    files: filesFolder(),
  });
  assert.match(report, /^session_events: 12 rows left out/m);
  assert.doesNotMatch(report, /^deploys/m);
  assert.match(report, /^sessions: 1 rows, 1 left out$/m);
  assert.match(report, /^runs: 5 rows, 1 left out$/m);
  assert.match(report, /Left out the workspace "empty"/);
  assert.match(report, /^Secrets that open with the key: 1$/m);
  assert.match(report, /^Files that are there with the right size: 1$/m);
  assert.match(report, /The cost of 1 runs includes/);
  assert.equal(readFileSync(path.join(folder, "secrets.key"), "utf8").trim(), process.env.APEX_SECRETS_KEY);
  assert.deepEqual(readdirSync(folder).sort(), ["apex.db", "secrets.key"]);

  const db = new Connection(path.join(folder, "apex.db"));
  const [user] = db.all("select * from users");
  assert.equal(user.password_hash, "scrypt$x$y");
  assert.equal(user.setup_done_at, T);

  const [secret] = db.all("select * from account_model_secrets");
  assert.equal(secret.label, "Claude Code OAuth token");
  assert.equal(
    decryptSecret(String(secret.value_ciphertext), `account_model_secrets:${secret.id}:${USER}:CLAUDE_CODE_OAUTH_TOKEN`),
    "sk-secret"
  );

  // A run's cost is its own, not that of the session it resumed.
  assert.deepEqual(
    db.all("select id, stats, agent_name, runtime, started_at from runs order by created_at").map((row) => ({ ...row })),
    [
      { id: "r1", stats: '{"costUsd":1}', agent_name: "Manager", runtime: "Claude", started_at: T + 60_005 },
      { id: "r2", stats: '{"costUsd":2.5}', agent_name: "Manager", runtime: "Claude", started_at: T + 120_005 },
      { id: "r3", stats: null, agent_name: "Manager", runtime: "Claude", started_at: T + 180_005 },
      { id: "r4", stats: '{"costUsd":0.5}', agent_name: "Manager", runtime: "Claude", started_at: T + 240_005 },
      { id: "r5", stats: '{"costUsd":0.25}', agent_name: "Manager", runtime: "Claude", started_at: T + 300_005 },
    ]
  );
  const [chat] = db.all("select title, agent from sessions");
  assert.equal(chat.title, "Größe 👍");
  assert.deepEqual(JSON.parse(String(chat.agent)).manager.stats, { costUsd: 0.25 });

  assert.deepEqual(
    db.all("select id, sent_at, versions from messages order by position").map((row) => [row.id, row.sent_at, JSON.parse(String(row.versions))]),
    [
      ["m1", T + 60_001, ['C:\\temp "m1"\n\ttwo']],
      ["m2", T + 90_000, ['C:\\temp "m2"\n\ttwo']],
      ["m3", T + 90_000, ['C:\\temp "m3"\n\ttwo']],
    ]
  );
  // What was about a session that is left out stays, without it.
  assert.deepEqual(db.all("select session_id from inbox_items order by id").map((row) => row.session_id), [CHAT, null]);
  // The server itself runs no agents: external workers do.
  assert.equal(JSON.parse(String(db.all("select value from worker_settings where worker_id = 'local'")[0].value)).enabled, false);
  db.close();
});

const changed = (change: (tables: Record<string, Row[]>) => void) => {
  const tables = data();
  change(tables);
  return lines(tables);
};

const refused: [string, () => string[], RegExp, string?][] = [
  ["a column nobody knows", () => changed((t) => (t.users[0].nickname = "a")), /Without a place in ApexBuild: nickname\./],
  ["a column that is missing", () => changed((t) => delete t.users[0].email), /Without a value: email\./],
  ["a table nobody knows", () => lines({ ...data(), pets: [{ id: "1" }] }), /ApexBuild has no table pets\./],
  ["a table nobody knows that has rows but wasn't exported", () => lines(data(), { pets: 3 }), /has 0 of the 3 rows of pets/],
  ["a run that works", () => changed((t) => (t.runs[0].status = "running")), /The run r1 is running\. Let ApexAgent's runs end first\./],
  ["rows that are missing", () => lines(data(), { users: 2 }), /has 1 of the 2 rows of users/],
  ["an export that was cut off", () => lines(data()).slice(0, -1), /cut off/],
  ["a row that refers to nothing", () => changed((t) => (t.files[0].session_id = USER)), /A row of files refers to one of sessions/],
  [
    "a secret of another key",
    () => changed((t) => (t.account_model_secrets[0].value_ciphertext = `v1:${"A".repeat(16)}:${"A".repeat(22)}:AAAA`)),
    /current key/,
  ],
  ["a file of another size", () => lines(data()), /1 of 1 files aren't in .* or have another size/, "other"],
];

for (const [name, make, message, content] of refused) {
  test(`${name} stops the import, which leaves nothing behind`, async () => {
    const folder = target();
    await assert.rejects(importApexAgent({ source: source(make()), data: folder, files: filesFolder(content && `${content}!`) }), message);
    assert.deepEqual(readdirSync(folder), []);
  });
}

test("a data directory that is in use is left alone", async () => {
  const folder = target();
  mkdirSync(folder);
  writeFileSync(path.join(folder, "apex.db"), "mine");
  await assert.rejects(importApexAgent({ source: source(lines(data())), data: folder }), /exists already/);
  assert.equal(readFileSync(path.join(folder, "apex.db"), "utf8"), "mine");
  assert.ok(!existsSync(path.join(folder, "secrets.key")));
});
