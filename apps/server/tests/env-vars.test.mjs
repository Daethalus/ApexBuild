// Workspace environment variables (docs/environment-variables.md): the store
// (encryption, validation, names only), run assignment snapshots (managers,
// subagents and workflow nodes get them; directors don't; edits apply to new
// runs only), and masking in events, tool results and run issues. Runs
// against the test database; no server is needed.
//
//   npm run db:test -w app
//   npm run test:env-vars -w app
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

/** @type {typeof import("../src/server/env-vars-store.ts")} */
let store;
/** @type {typeof import("../src/server/runs.ts")} */
let runs;
/** @type {typeof import("../src/server/platform-tools/index.ts")} */
let platformTools;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
/** @type {typeof import("../src/server/db/schema.ts")} */
let schema;
/** @type {typeof import("drizzle-orm")} */
let drizzle;
let envVars;

const userIds = [];
const workspaceIds = [];
let ada;
let ws;
let otherWs;

async function user(name) {
  const [row] = await sql`
    insert into users (email, name) values (${`env-${randomUUID()}@example.com`}, ${name}) returning id`;
  userIds.push(row.id);
  return row.id;
}

async function workspace(name, members) {
  const [row] = await sql`
    insert into workspaces (name, slug) values (${name}, ${`env-${randomUUID().slice(0, 8)}`}) returning id, slug`;
  workspaceIds.push(row.id);
  for (const [member, role] of members) {
    await sql`insert into workspace_members (workspace_id, user_id, role) values (${row.id}, ${member}, ${role})`;
  }
  return row;
}

async function session(workspaceId, kind = "chat", userId = ada) {
  const [row] = await sql`
    insert into sessions (workspace_id, title, kind, user_id)
    values (${workspaceId}, 'Env test', ${kind}, ${userId})
    returning id`;
  return row.id;
}

const agent = (name = "Env test") => ({
  id: randomUUID(),
  name,
  instructions: "Test agent.",
  runtimes: [],
  sandbox: false,
});

async function queue(sessionId, role = "manager", trigger = "user") {
  const { db } = dbModule;
  const { eq } = drizzle;
  return db().transaction(async (tx) => {
    const [row] = await tx.select().from(schema.sessions).where(eq(schema.sessions.id, sessionId));
    return runs.queueRun(tx, {
      session: row,
      prompt: "Hello",
      events: [],
      agent: agent(),
      role,
      trigger,
    });
  });
}

async function assignmentOf(runId) {
  const token = `token-${randomUUID()}`;
  const { createHash } = await import("node:crypto");
  await sql`update runs set token_hash = ${createHash("sha256").update(token).digest("hex")} where id = ${runId}`;
  const result = await runs.getAssignment(runId, token);
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result.value;
}

before(async () => {
  store = await import("../src/server/env-vars-store.ts");
  runs = await import("../src/server/runs.ts");
  platformTools = await import("../src/server/platform-tools/index.ts");
  dbModule = await import("../src/server/db/index.ts");
  schema = await import("../src/server/db/schema.ts");
  drizzle = await import("drizzle-orm");
  envVars = await import("@apex/protocol/env-vars");
  ada = await user("Ada");
  ws = await workspace("Env vars", [[ada, "admin"]]);
  otherWs = await workspace("Other env vars", [[ada, "admin"]]);
});

after(async () => {
  for (const id of workspaceIds) {
    await sql`delete from tasks where workspace_id = ${id}`.catch(() => null);
    await sql`delete from workspaces where id = ${id}`.catch(() => null);
  }
  for (const id of userIds) await sql`delete from users where id = ${id}`.catch(() => null);
  if (dbModule) await dbModule.closeDb();
});

const secret = `sk-elevenlabs-${randomUUID()}`;

test("names are validated and values are encrypted, write-only secrets", async (t) => {
  for (const name of ["", "1BAD", "HAS-DASH", "HAS SPACE", "PATH", "HOME", "APEX_RUN_TOKEN", "ANTHROPIC_API_KEY"]) {
    assert.ok(envVars.envVarNameProblem(name), `${name} is refused`);
  }
  for (const name of ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID", "_private"]) {
    assert.equal(envVars.envVarNameProblem(name), null, `${name} is accepted`);
  }
  for (const body of [{}, { value: "" }, { value: "  " }, { value: "two\nlines" }, { value: 42 }, []]) {
    await assert.rejects(store.setWorkspaceEnvVar(ws.id, ada, "ELEVENLABS_API_KEY", body), (err) => {
      assert.equal(err.status, 400, JSON.stringify(body));
      return true;
    });
  }
  await assert.rejects(
    store.setWorkspaceEnvVar(ws.id, ada, "ELEVENLABS_API_KEY", { value: "x".repeat(envVars.ENV_VAR_LIMITS.valueMax + 1) }),
    (err) => err.status === 400
  );

  const variable = await store.setWorkspaceEnvVar(ws.id, ada, "ELEVENLABS_API_KEY", { value: `  ${secret}  ` });
  assert.equal(variable.name, "ELEVENLABS_API_KEY");
  assert.equal(variable.readable, true);
  assert.ok(!JSON.stringify(variable).includes(secret), "the response never contains the value");

  const [row] = await sql`
    select value_ciphertext, created_by, updated_by from workspace_environment_variables
    where workspace_id = ${ws.id} and name = 'ELEVENLABS_API_KEY'`;
  assert.ok(row.value_ciphertext.startsWith("v1:"));
  assert.ok(!row.value_ciphertext.includes(secret));
  assert.equal(row.created_by, ada);
  assert.equal(row.updated_by, ada);

  const listed = await store.environmentVariablesInfo(ws.id);
  assert.deepEqual(listed.variables.map((item) => item.name), ["ELEVENLABS_API_KEY"]);
  assert.ok(!JSON.stringify(listed).includes(secret), "the list has names and metadata only");
  assert.equal(listed.developmentKey, false);
  assert.equal(listed.maxVariables, envVars.ENV_VAR_LIMITS.maxVariables);

  // Another workspace and its list stay separate.
  await store.setWorkspaceEnvVar(otherWs.id, ada, "OTHER_KEY", { value: "other-value" });
  assert.deepEqual((await store.listWorkspaceEnvVars(ws.id)).map((item) => item.name), ["ELEVENLABS_API_KEY"]);
  assert.deepEqual((await store.listWorkspaceEnvVars(otherWs.id)).map((item) => item.name), ["OTHER_KEY"]);

  // Updating replaces the value and keeps one row, never shown again.
  const replaced = await store.setWorkspaceEnvVar(ws.id, ada, "ELEVENLABS_API_KEY", { value: "sk-new" });
  assert.equal(replaced.readable, true);
  const rows = await sql`
    select value_ciphertext from workspace_environment_variables
    where workspace_id = ${ws.id} and name = 'ELEVENLABS_API_KEY'`;
  assert.equal(rows.length, 1);
  assert.equal((await store.loadWorkspaceEnvValues(dbModule.db(), ws.id)).ELEVENLABS_API_KEY, "sk-new");

  // A ciphertext moved to another row doesn't decrypt (encryption is bound to
  // workspace and variable name); settings marks it unreadable without failing.
  await sql`
    update workspace_environment_variables
    set value_ciphertext = ${row.value_ciphertext}
    where workspace_id = ${otherWs.id} and name = 'OTHER_KEY'`;
  assert.equal((await store.listWorkspaceEnvVars(otherWs.id))[0].readable, false);
  assert.deepEqual(await store.loadWorkspaceEnvValues(dbModule.db(), otherWs.id), {});

  // Restore the value for the run tests.
  await store.setWorkspaceEnvVar(ws.id, ada, "ELEVENLABS_API_KEY", { value: secret });
  assert.equal(await store.deleteWorkspaceEnvVar(otherWs.id, "OTHER_KEY"), true);
  assert.equal(await store.deleteWorkspaceEnvVar(otherWs.id, "OTHER_KEY"), false);
});

test("a run gets the workspace's snapshot; edits apply to new runs only", async (t) => {
  const first = await queue(await session(ws.id));
  const [firstRow] = await sql`
    select assignment as assignment, environment_variables_ciphertext as snapshot
    from runs where id = ${first.id}`;
  assert.ok(firstRow.snapshot.startsWith("v1:"));
  assert.ok(!firstRow.snapshot.includes(secret), "the snapshot is encrypted");
  assert.ok(!JSON.stringify(firstRow.assignment).includes(secret), "the value is never in the stored assignment");
  const firstAssignment = await assignmentOf(first.id);
  assert.deepEqual(firstAssignment.environmentVariables, { ELEVENLABS_API_KEY: secret });

  // A manager, a subagent and a workflow node all get it; a director never does.
  const worker = await queue(await session(ws.id, "subagent"), "worker");
  assert.deepEqual((await assignmentOf(worker.id)).environmentVariables, { ELEVENLABS_API_KEY: secret });
  const node = await queue(await session(ws.id, "workflow"), "manager", "workflow");
  assert.deepEqual((await assignmentOf(node.id)).environmentVariables, { ELEVENLABS_API_KEY: secret });
  const director = await queue(await session(ws.id, "director"), "director");
  assert.deepEqual((await assignmentOf(director.id)).environmentVariables, {});

  // Editing applies to a new run; the queued run keeps its snapshot.
  await store.setWorkspaceEnvVar(ws.id, ada, "ELEVENLABS_API_KEY", { value: "sk-updated" });
  assert.deepEqual((await assignmentOf(first.id)).environmentVariables, { ELEVENLABS_API_KEY: secret });
  const second = await queue(await session(ws.id));
  assert.deepEqual((await assignmentOf(second.id)).environmentVariables, { ELEVENLABS_API_KEY: "sk-updated" });

  // Deleting applies to a run queued afterwards too.
  await store.deleteWorkspaceEnvVar(ws.id, "ELEVENLABS_API_KEY");
  const third = await queue(await session(ws.id));
  assert.deepEqual((await assignmentOf(third.id)).environmentVariables, {});
  assert.deepEqual((await assignmentOf(second.id)).environmentVariables, { ELEVENLABS_API_KEY: "sk-updated" });

  // A run queued by an older backend (no snapshot) falls back to current values.
  await store.setWorkspaceEnvVar(ws.id, ada, "ELEVENLABS_API_KEY", { value: secret });
  const sid = await session(ws.id);
  const runId = `run-${randomUUID()}`;
  const token = `token-${randomUUID()}`;
  const { createHash } = await import("node:crypto");
  await sql`
    insert into runs (id, session_id, status, trigger, assignment, lease_expires_at, token_hash)
    values (
      ${runId}, ${sid}, 'running', 'user',
      ${sql.json({
        runId,
        sessionId: sid,
        prompt: "Hi",
        history: [],
        agent: agent(),
        role: "manager",
        environment: "",
        tools: [],
      })},
      now() + 300000,
      ${createHash("sha256").update(token).digest("hex")}
    )`;
  const fallback = await runs.getAssignment(runId, token);
  assert.equal(fallback.status, "ok");
  assert.deepEqual(fallback.value.environmentVariables, { ELEVENLABS_API_KEY: secret });
});

test("values are masked in events, tool results and run issues", async (t) => {
  const masked = secret;
  await store.setWorkspaceEnvVar(ws.id, ada, "ELEVENLABS_API_KEY", { value: masked });
  const sid = await session(ws.id);
  const run = await queue(sid);
  const token = `token-${randomUUID()}`;
  const { createHash } = await import("node:crypto");
  await sql`update runs set token_hash = ${createHash("sha256").update(token).digest("hex")} where id = ${run.id}`;

  // Runner events: message deltas and tool output are masked before storage.
  const messageId = `m-${randomUUID()}`;
  const result = await runs.ingestEvents(run.id, token, [
    { type: "run-started", seq: 1 },
    { type: "message-start", seq: 2, messageId },
    { type: "text-delta", seq: 3, messageId, delta: `the key is ${masked} and done` },
    {
      type: "tool-updated",
      seq: 4,
      messageId,
      tool: {
        id: "t1",
        name: "bash",
        state: "output-available",
        input: { command: `echo ${masked}` },
        output: `output: ${masked}`,
      },
    },
    { type: "message-finish", seq: 5, messageId },
    { type: "run-finished", seq: 6, status: "completed" },
  ]);
  assert.equal(result.status, "ok", JSON.stringify(result));
  const [message] = await sql`select versions, tools from messages where id = ${messageId}`;
  assert.ok(!JSON.stringify(message).includes(masked), "stored message has no value");
  assert.match(JSON.stringify(message), /\*\*\*/);
  const events = await sql`select event as event from session_events where session_id = ${sid}`;
  assert.ok(events.length > 0);
  for (const event of events) assert.ok(!JSON.stringify(event.event).includes(masked), "stored event has no value");

  // Platform tool output: a task description carrying the value is masked in
  // the stored call and the answer the model reads.
  await sql`
    insert into tasks (workspace_id, number, title, description)
    values (${ws.id}, 9001, 'Leak check', ${`description with ${masked}`})`;
  const taskRun = await queue(await session(ws.id));
  const taskToken = `token-${randomUUID()}`;
  await sql`update runs set token_hash = ${createHash("sha256").update(taskToken).digest("hex")} where id = ${taskRun.id}`;
  const callId = randomUUID();
  const listed = await platformTools.callPlatformTool(taskRun.id, taskToken, "get_task", {
    callId,
    input: { task: "#9001" },
    waitMs: 95_000,
  });
  assert.equal(listed.status, "ok", JSON.stringify(listed));
  assert.equal(listed.value.isError, false, listed.value.content);
  assert.ok(!listed.value.content.includes(masked), "the tool result masks the value");
  assert.match(listed.value.content, /\*\*\*/);
  const [storedCall] = await sql`
    select input as input, result as result from run_tool_calls
    where run_id = ${taskRun.id} and call_id = ${callId}`;
  assert.ok(!JSON.stringify(storedCall.input).includes(masked) && !JSON.stringify(storedCall.result).includes(masked));

  // Run issues: console output and messages are masked in the row and log.
  const { recordRunIssue } = await import("../src/server/run-issues.ts");
  await recordRunIssue(null, {
    runId: taskRun.id,
    source: "worker",
    kind: "sandbox_destroyed",
    message: `console said ${masked}`,
    details: { output: `env printed ${masked} too` },
  });
  const [issue] = await sql`
    select message, details from run_issues where run_id = ${taskRun.id} order by created_at desc limit 1`;
  assert.ok(!JSON.stringify(issue).includes(masked), "the run issue masks the value");
  assert.match(issue.message, /\*\*\*/);
  assert.match(issue.details.output, /\*\*\*/);
});
