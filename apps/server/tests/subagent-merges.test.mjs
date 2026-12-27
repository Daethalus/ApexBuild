// Subagent branches merged into their manager's branch (docs/auto-merge.md §7).
// The backend's own functions run against the test database, with GitHub
// replaced by a fake `fetch`: queueing on completion, the sweeper's merge,
// creating a manager branch that was never pushed, waiting for a busy
// manager, the conflict fixer, the held wake and its report, and that the
// default branch only moves with the workspace's setting on.
//
//   npm run db:test -w app
//   npm run test:subagent-merges -w app
//
// Needs `tsx` (the modules use the app's `@/` imports). Skipped when the test
// database can't be reached. Each test workspace is removed in finally.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

/** @type {typeof import("../src/server/pull-requests.ts")} */
let pullRequests;
/** @type {typeof import("../src/server/subagents.ts")} */
let subagentsModule;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
/** @type {typeof import("../src/server/secrets.ts")} */
let secrets;

const workspaceIds = [];
const userIds = [];

before(async () => {
  pullRequests = await import("../src/server/pull-requests.ts");
  subagentsModule = await import("../src/server/subagents.ts");
  dbModule = await import("../src/server/db/index.ts");
  secrets = await import("../src/server/secrets.ts");
});

after(async () => {
  {
    for (const id of workspaceIds) {
      await sql`delete from workspaces where id = ${id}`.catch(async () => {
        // Rows without cascades first (sessions, agents, subagents).
        await sql`delete from subagents where workspace_id = ${id}`;
        await sql`delete from runs where session_id in (select id from sessions where workspace_id = ${id})`;
        await sql`delete from sessions where workspace_id = ${id} and kind = 'subagent'`;
        await sql`delete from sessions where workspace_id = ${id}`;
        await sql`delete from agents where workspace_id = ${id}`;
        await sql`delete from workspaces where id = ${id}`;
      });
    }
    for (const id of userIds) await sql`delete from users where id = ${id}`;
  }
});

/**
 * GitHub, faked: `routes` answers by "METHOD /path"; every call is recorded.
 * Calls to anything but api.github.com fail the test.
 */
function fakeGitHub(routes) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    assert.equal(u.host, "api.github.com", `unexpected fetch to ${u}`);
    const key = `${init.method ?? "GET"} ${u.pathname}`;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ key, body });
    const route = routes[key];
    assert.ok(route, `unexpected GitHub call ${key}`);
    const [status, response] = typeof route === "function" ? route(body, calls) : route;
    return new Response(response === undefined ? null : JSON.stringify(response), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, restore: () => (globalThis.fetch = original) };
}

/** A workspace with a GitHub repository, a manager chat session and agents. */
async function setUp({ autoMerge = false } = {}) {
  const [user] = await sql`
    insert into users (email, name) values (${`merge-${randomUUID()}@example.com`}, 'Merge test')
    returning id`;
  userIds.push(user.id);
  const [workspace] = await sql`
    insert into workspaces (name, slug, auto_merge)
    values ('Subagent merges', ${`merges-${randomUUID().slice(0, 8)}`}, ${autoMerge})
    returning id`;
  workspaceIds.push(workspace.id);
  await sql`insert into workspace_members (workspace_id, user_id, role)
    values (${workspace.id}, ${user.id}, 'admin')`.catch(() => null);

  const credentialId = randomUUID();
  await sql`
    insert into git_credentials (id, user_id, name, host, username, token_ciphertext, token_hint)
    values (${credentialId}, ${user.id}, 'GitHub', 'github.com', 'x-access-token',
      ${secrets.encryptSecret("ghp_test_token", `git_credentials:${credentialId}`)}, 'oken')`;
  const [repository] = await sql`
    insert into repositories (workspace_id, name, url, default_branch)
    values (${workspace.id}, 'web', 'https://github.com/acme/web', 'main')
    returning id`;
  // The session's person reaches it with their own token.
  await sql`insert into repository_access (repository_id, user_id, credential_id)
    values (${repository.id}, ${user.id}, ${credentialId})`;

  const runtimes = JSON.stringify([{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }]);
  const [manager] = await sql`
    insert into agents (workspace_id, user_id, name, role, instructions, runtimes, is_default)
    values (${workspace.id}, ${user.id}, 'Manager', 'manager', 'Test.', ${runtimes}, true)
    returning id`;
  const [worker] = await sql`
    insert into agents (workspace_id, user_id, name, role, instructions, runtimes)
    values (${workspace.id}, ${user.id}, 'Worker', 'worker', 'Test.', ${runtimes})
    returning id`;

  const [session] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, agent_id)
    values (${workspace.id}, ${user.id}, 'Build the thing', 'chat', ${manager.id})
    returning id`;
  return { userId: user.id, workspaceId: workspace.id, repositoryId: repository.id, sessionId: session.id, workerId: worker.id };
}

/** A delegated subagent of the manager session that pushed `sha` to `branch`. */
async function addSubagent(env, { branch, sha, status = "completed", batchId = randomUUID() }) {
  const [child] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, parent_session_id, agent_id)
    values (${env.workspaceId}, ${env.userId}, 'Worker: part', 'subagent', ${env.sessionId}, ${env.workerId})
    returning id`;
  const [row] = await sql`
    insert into subagents (workspace_id, parent_session_id, session_id, batch_id, spawned_by_run_id,
      agent_id, agent_name, title, prompt, run_id, status, step, result, finished_at)
    values (${env.workspaceId}, ${env.sessionId}, ${child.id}, ${batchId}, 'run-manager',
      ${env.workerId}, 'Worker', 'Part', 'Do the part.', ${`run-${randomUUID()}`}, ${status},
      'Finished', 'Did the part.', now())
    returning id`;
  await sql`
    insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${child.id}, ${env.repositoryId}, ${branch}, 'main', ${sha})`;
  return { sessionId: child.id, subagentId: row.id, batchId };
}

const repoRow = async (sessionId, repositoryId) =>
  (
    await sql`select * from session_repositories
      where session_id = ${sessionId} and repository_id = ${repositoryId}`
  )[0];

const queue = (sessionId, workspaceId) =>
  dbModule.db().transaction((tx) => pullRequests.queueAutoMergeForSession(tx, sessionId, workspaceId));

const inFlight = (sessionId) =>
  dbModule.db().transaction((tx) => subagentsModule.mergesIntoSessionInFlight(tx, sessionId));

/** The sweeper claims every pending row it can, one sweep per call. */
const sweep = () => pullRequests.sweepAutoMerges();

/** The manager's wake runs, oldest first, with their prompts. */
const wakes = (sessionId) =>
  sql`select id, assignment->>'prompt' as prompt from runs
    where session_id = ${sessionId} and trigger = 'wake' order by created_at`;

const workBranch = (sessionId) => `apex/${sessionId.replaceAll("-", "").slice(0, 8)}`;

test("a completed subagent's branch is merged into the manager's branch", async () => {
  const env = await setUp();
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/manager1', 'main', 'm1')`;
  const sub = await addSubagent(env, { branch: "apex/sub1", sha: "s1" });

  await queue(sub.sessionId, env.workspaceId);
  let row = await repoRow(sub.sessionId, env.repositoryId);
  assert.equal(row.auto_merge_state, "pending");
  assert.equal(row.auto_merge_into, "apex/manager1");
  assert.equal(await inFlight(env.sessionId), true, "the wake waits for the merge");
  // The sweeper's wake reconciliation skips the session while it waits.
  await subagentsModule.reconcileWakes();
  await subagentsModule.wakeSession(env.sessionId);
  assert.equal((await wakes(env.sessionId)).length, 0, "no wake while the merge is queued");

  const github = fakeGitHub({ "POST /repos/acme/web/merges": [201, { sha: "merge1" }] });
  try {
    await sweep();
  } finally {
    github.restore();
  }
  assert.deepEqual(github.calls.map((c) => c.key), ["POST /repos/acme/web/merges"]);
  assert.deepEqual(github.calls[0].body, {
    base: "apex/manager1",
    head: "s1",
    commit_message: "Merge apex/sub1 into apex/manager1",
  });

  row = await repoRow(sub.sessionId, env.repositoryId);
  assert.equal(row.auto_merge_state, "merged");
  assert.equal(row.auto_merge_sha, "merge1");
  const managerRow = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(managerRow.branch, "apex/manager1");
  assert.equal(managerRow.pushed_sha, "merge1");
  // Auto-merge into main is off: the manager's row isn't queued.
  assert.equal(managerRow.auto_merge_state, null);
  assert.equal(await inFlight(env.sessionId), false);

  // The wake follows the merge, and its report says what landed where.
  await subagentsModule.reconcileWakes();
  const [wake] = await wakes(env.sessionId);
  assert.ok(wake, "the manager is woken once the merge is done");
  assert.match(wake.prompt, /Branches \(ApexBuild\):\n- web: apex\/sub1 was merged into apex\/manager1 as merge1\./);
});

test("a manager branch that was never pushed starts at the subagent's commit", async () => {
  const env = await setUp();
  const sub = await addSubagent(env, { branch: "apex/sub2", sha: "s2" });
  await queue(sub.sessionId, env.workspaceId);
  assert.equal((await repoRow(sub.sessionId, env.repositoryId)).auto_merge_into, workBranch(env.sessionId));

  const github = fakeGitHub({
    "POST /repos/acme/web/merges": [404, { message: "Base does not exist" }],
    "POST /repos/acme/web/git/refs": [201, { ref: `refs/heads/${workBranch(env.sessionId)}` }],
  });
  try {
    await sweep();
  } finally {
    github.restore();
  }
  assert.deepEqual(github.calls[1].body, { ref: `refs/heads/${workBranch(env.sessionId)}`, sha: "s2" });
  const managerRow = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(managerRow.branch, workBranch(env.sessionId));
  assert.equal(managerRow.base_branch, "main");
  assert.equal(managerRow.pushed_sha, "s2");
  assert.equal((await repoRow(sub.sessionId, env.repositoryId)).auto_merge_state, "merged");
});

test("merges wait while the manager has a run, and skip failed subagents", async () => {
  const env = await setUp();
  await sql`update sessions set active_run = ${sql.json({ id: "run-busy", status: "running" })}
    where id = ${env.sessionId}`;
  const sub = await addSubagent(env, { branch: "apex/sub3", sha: "s3" });
  const failed = await addSubagent(env, { branch: "apex/sub3f", sha: "s3f", status: "failed" });
  await queue(sub.sessionId, env.workspaceId);
  await queue(failed.sessionId, env.workspaceId);
  assert.equal((await repoRow(failed.sessionId, env.repositoryId)).auto_merge_state, null);

  // Busy: nothing reaches GitHub, the row stays queued.
  let github = fakeGitHub({});
  try {
    await sweep();
  } finally {
    github.restore();
  }
  assert.equal(github.calls.length, 0);
  assert.equal((await repoRow(sub.sessionId, env.repositoryId)).auto_merge_state, "pending");

  await sql`update sessions set active_run = null where id = ${env.sessionId}`;
  github = fakeGitHub({
    "POST /repos/acme/web/merges": [404, { message: "Base does not exist" }],
    "POST /repos/acme/web/git/refs": [201, {}],
  });
  try {
    await sweep();
  } finally {
    github.restore();
  }
  assert.equal((await repoRow(sub.sessionId, env.repositoryId)).auto_merge_state, "merged");

  // The report tells the manager the failed subagent's branch wasn't merged.
  await subagentsModule.wakeSession(env.sessionId);
  const [wake] = await wakes(env.sessionId);
  assert.match(wake.prompt, /apex\/sub3f was not merged because the subagent failed/);
});

test("a conflict starts a fixer of the manager's session, then the merge is retried", async () => {
  const env = await setUp({ autoMerge: true });
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/manager4', 'main', 'm4')`;
  const sub = await addSubagent(env, { branch: "apex/sub4", sha: "s4" });
  await queue(sub.sessionId, env.workspaceId);

  // With subagent merges in flight, the manager's merge into main isn't queued.
  await queue(env.sessionId, env.workspaceId);
  assert.equal((await repoRow(env.sessionId, env.repositoryId)).auto_merge_state, null);

  let github = fakeGitHub({ "POST /repos/acme/web/merges": [409, { message: "Merge conflict" }] });
  try {
    await sweep();
  } finally {
    github.restore();
  }
  const row = await repoRow(sub.sessionId, env.repositoryId);
  assert.equal(row.auto_merge_state, "conflict");
  assert.equal(row.auto_merge_attempts, 1);
  assert.ok(row.conflict_subagent_id);

  // The fixer is a subagent of the manager's session, on the subagent's branch.
  const [fixer] = await sql`select * from subagents where id = ${row.conflict_subagent_id}`;
  assert.equal(fixer.parent_session_id, env.sessionId);
  assert.equal(fixer.spawned_by_run_id, null);
  const fixerRow = await repoRow(fixer.session_id, env.repositoryId);
  assert.equal(fixerRow.branch, "apex/sub4");
  assert.equal(fixerRow.base_branch, "apex/manager4");
  const [fixerRun] = await sql`select assignment->>'prompt' as prompt from runs where id = ${fixer.run_id}`;
  assert.match(fixerRun.prompt, /automatic merge of apex\/sub4 into apex\/manager4/);
  assert.match(fixerRun.prompt, /git merge origin\/apex\/manager4/);
  assert.equal(await inFlight(env.sessionId), true, "the wake waits for the fixer");

  // The fixer pushes and finishes: its push is the subagent's, and the merge is queued again.
  await sql`update session_repositories set pushed_sha = 's4-fixed'
    where session_id = ${fixer.session_id} and repository_id = ${env.repositoryId}`;
  await dbModule.db().transaction(async (tx) => {
    await subagentsModule.finishSubagentRun(
      tx,
      { id: fixer.run_id, sessionId: fixer.session_id, trigger: "subagent" },
      "completed"
    );
  });
  const requeued = await repoRow(sub.sessionId, env.repositoryId);
  assert.equal(requeued.pushed_sha, "s4-fixed");
  assert.equal(requeued.auto_merge_state, "pending");
  assert.equal(requeued.conflict_subagent_id, null);

  github = fakeGitHub({ "POST /repos/acme/web/merges": [201, { sha: "merge4" }] });
  try {
    await sweep();
  } finally {
    github.restore();
  }
  assert.equal(github.calls[0].body.head, "s4-fixed");
  assert.equal(github.calls[0].body.base, "apex/manager4");
  assert.equal((await repoRow(sub.sessionId, env.repositoryId)).auto_merge_state, "merged");
  assert.equal((await repoRow(env.sessionId, env.repositoryId)).pushed_sha, "merge4");

  // Only now does the manager's branch go on to main (the checkbox is on).
  await queue(env.sessionId, env.workspaceId);
  const managerRow = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(managerRow.auto_merge_state, "pending");
  assert.equal(managerRow.auto_merge_into, "main");
  // Not this file's subject (docs/auto-merge.md §2): keep later sweeps off it.
  await sql`update session_repositories set auto_merge_state = null
    where session_id = ${env.sessionId}`;
});

test("a subagent that pushed the manager's branch itself needs no merge", async () => {
  const env = await setUp();
  const sub = await addSubagent(env, { branch: workBranch(env.sessionId), sha: "s5" });
  await queue(sub.sessionId, env.workspaceId);
  const github = fakeGitHub({});
  try {
    await sweep();
  } finally {
    github.restore();
  }
  assert.equal(github.calls.length, 0);
  assert.equal((await repoRow(sub.sessionId, env.repositoryId)).auto_merge_state, "merged");
  const managerRow = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(managerRow.branch, workBranch(env.sessionId));
  assert.equal(managerRow.pushed_sha, "s5");
});

/** `console.error`, muted: a refused cleanup is logged, not a failed test. */
async function withoutErrorLog(run) {
  const original = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = original;
  }
}

test("delete after merge: a subagent's branch goes once its work is in the manager's", async () => {
  const env = await setUp();
  await sql`update repositories set delete_branch_after_merge = true where id = ${env.repositoryId}`;
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/manager6', 'main', 'm6')`;
  const sub = await addSubagent(env, { branch: "apex/sub6", sha: "s6" });
  await queue(sub.sessionId, env.workspaceId);

  const github = fakeGitHub({
    "POST /repos/acme/web/merges": [201, { sha: "merge6" }],
    "GET /repos/acme/web/git/ref/heads/apex/sub6": [
      200,
      { ref: "refs/heads/apex/sub6", object: { sha: "s6" } },
    ],
    "DELETE /repos/acme/web/git/refs/heads/apex/sub6": [204],
  });
  try {
    await sweep();
  } finally {
    github.restore();
  }
  assert.deepEqual(
    github.calls.map((c) => c.key),
    [
      "POST /repos/acme/web/merges",
      "GET /repos/acme/web/git/ref/heads/apex/sub6",
      "DELETE /repos/acme/web/git/refs/heads/apex/sub6",
    ]
  );
  assert.equal((await repoRow(sub.sessionId, env.repositoryId)).auto_merge_state, "merged");
  assert.equal((await repoRow(env.sessionId, env.repositoryId)).pushed_sha, "merge6");
});

test("delete after merge: a branch that moved after the merge is left alone", async () => {
  const env = await setUp();
  await sql`update repositories set delete_branch_after_merge = true where id = ${env.repositoryId}`;
  const sub = await addSubagent(env, { branch: "apex/sub7", sha: "s7" });
  await queue(sub.sessionId, env.workspaceId);

  const github = fakeGitHub({
    "POST /repos/acme/web/merges": [201, { sha: "merge7" }],
    "GET /repos/acme/web/git/ref/heads/apex/sub7": [200, { object: { sha: "s7-new" } }],
  });
  try {
    await withoutErrorLog(() => sweep());
  } finally {
    github.restore();
  }
  // Somebody pushed after the merge: that commit is not in the manager's
  // branch, so the branch is new work and stays.
  assert.deepEqual(
    github.calls.map((c) => c.key),
    [
      "POST /repos/acme/web/merges",
      "GET /repos/acme/web/git/ref/heads/apex/sub7",
    ]
  );
  assert.equal((await repoRow(sub.sessionId, env.repositoryId)).auto_merge_state, "merged");
});

test("delete after merge: a chat session's branch goes when it reaches the default branch", async () => {
  const env = await setUp({ autoMerge: true });
  await sql`update repositories set delete_branch_after_merge = true where id = ${env.repositoryId}`;
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/main8', 'main', 'm8')`;
  await queue(env.sessionId, env.workspaceId);
  assert.equal((await repoRow(env.sessionId, env.repositoryId)).auto_merge_state, "pending");

  const github = fakeGitHub({
    "POST /repos/acme/web/merges": [201, { sha: "merge8" }],
    "GET /repos/acme/web/git/ref/heads/apex/main8": [200, { object: { sha: "m8" } }],
    "DELETE /repos/acme/web/git/refs/heads/apex/main8": [204],
  });
  try {
    await sweep();
  } finally {
    github.restore();
  }
  assert.deepEqual(github.calls.map((c) => c.key), [
    "POST /repos/acme/web/merges",
    "GET /repos/acme/web/git/ref/heads/apex/main8",
    "DELETE /repos/acme/web/git/refs/heads/apex/main8",
  ]);
  const row = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(row.auto_merge_state, "merged");
  assert.equal(row.auto_merge_sha, "merge8");
});
