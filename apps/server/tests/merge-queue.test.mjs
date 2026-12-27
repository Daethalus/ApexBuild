// The merge queue's agent-facing tools (docs/merge-queue.md): claiming a
// queued merge, finishing it as merged or ready, releasing it, the target
// branch's exclusivity, the sweeper staying off a claimed row, and a claim
// ending with its run. The backend's own functions run against the test
// database, with GitHub replaced by a fake `fetch`.
//
//   npm run db:test -w app
//   npm run test:merge-queue -w app
//
// Needs `tsx` (the modules use the app's `@/` imports). Skipped when the test
// database can't be reached. Each test workspace is removed in finally.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

/** @type {typeof import("../src/server/merge-queue.ts")} */
let mergeQueue;
/** @type {typeof import("../src/server/pull-requests.ts")} */
let pullRequests;
/** @type {typeof import("../src/server/subagents.ts")} */
let subagentsModule;
/** @type {typeof import("../src/server/git-store.ts")} */
let gitStore;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
/** @type {typeof import("../src/server/secrets.ts")} */
let secrets;

const workspaceIds = [];
const userIds = [];

before(async () => {
  mergeQueue = await import("../src/server/merge-queue.ts");
  pullRequests = await import("../src/server/pull-requests.ts");
  subagentsModule = await import("../src/server/subagents.ts");
  gitStore = await import("../src/server/git-store.ts");
  dbModule = await import("../src/server/db/index.ts");
  secrets = await import("../src/server/secrets.ts");
});

after(async () => {
  {
    for (const id of workspaceIds) {
      await sql`delete from workspaces where id = ${id}`.catch(async () => {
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

/** GitHub, faked: `routes` answers by "METHOD /path"; every call is recorded. */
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
    insert into users (email, name) values (${`queue-${randomUUID()}@example.com`}, 'Queue test')
    returning id`;
  userIds.push(user.id);
  const [workspace] = await sql`
    insert into workspaces (name, slug, auto_merge)
    values ('Merge queue', ${`queue-${randomUUID().slice(0, 8)}`}, ${autoMerge})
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
  return {
    userId: user.id,
    workspaceId: workspace.id,
    repositoryId: repository.id,
    sessionId: session.id,
    managerId: manager.id,
    workerId: worker.id,
  };
}

/** A delegated subagent of the manager session that pushed `sha` to `branch`. */
async function addSubagent(env, { branch, sha, into = "apex/manager1" }) {
  const [child] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, parent_session_id, agent_id)
    values (${env.workspaceId}, ${env.userId}, ${`Worker: ${branch}`}, 'subagent', ${env.sessionId}, ${env.workerId})
    returning id`;
  await sql`
    insert into subagents (workspace_id, parent_session_id, session_id, batch_id, spawned_by_run_id,
      agent_id, agent_name, title, prompt, run_id, status, step, result, finished_at)
    values (${env.workspaceId}, ${env.sessionId}, ${child.id}, ${randomUUID()}, 'run-manager',
      ${env.workerId}, 'Worker', 'Part', 'Do the part.', ${`run-${randomUUID()}`}, 'completed',
      'Finished', 'Did the part.', now())`;
  await sql`
    insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${child.id}, ${env.repositoryId}, ${branch}, 'main', ${sha})`;
  await dbModule.db().transaction((tx) =>
    pullRequests.queueAutoMergeForSession(tx, child.id, env.workspaceId)
  );
  await sql`update session_repositories set auto_merge_into = ${into}
    where session_id = ${child.id} and repository_id = ${env.repositoryId}`;
  return child.id;
}

/** A session that merges another's branch, with its own row for the target. */
async function addMerger(env, { agentName = "Worker", branch = "apex/manager1" } = {}) {
  const [session] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, parent_session_id, agent_id)
    values (${env.workspaceId}, ${env.userId}, 'Worker: merge', 'subagent', ${env.sessionId}, ${env.workerId})
    returning id`;
  await sql`
    insert into session_repositories (session_id, repository_id, branch, base_branch)
    values (${session.id}, ${env.repositoryId}, ${branch}, 'main')`;
  return toolContext(env, { sessionId: session.id, agentName, role: "worker" });
}

/** The context a platform tool gets from its run. */
function toolContext(env, { sessionId, agentName = "Manager", role = "manager" } = {}) {
  return {
    run: { id: `run-${randomUUID()}` },
    sessionId,
    workspaceId: env.workspaceId,
    workspaceSlug: "test",
    role,
    agent: { id: role === "manager" ? env.managerId : env.workerId, name: agentName },
    actor: { kind: "agent", agent: { id: env.workerId, name: agentName } },
    subagent: null,
  };
}

const run = (fn) => dbModule.db().transaction((tx) => fn(tx));

const claim = (ctx, input) => run((tx) => mergeQueue.claimMerge(tx, ctx, input));
const finish = (ctx, input) => run((tx) => mergeQueue.finishMerge(tx, ctx, input));
const release = (ctx, input) => run((tx) => mergeQueue.releaseMerge(tx, ctx, input));
const list = (ctx, input = {}) => run((tx) => mergeQueue.listMerges(tx, ctx, input));

const repoRow = async (sessionId, repositoryId) =>
  (
    await sql`select * from session_repositories
      where session_id = ${sessionId} and repository_id = ${repositoryId}`
  )[0];

/** A refused tool call, as the model reads it. */
async function refusal(promise) {
  try {
    await promise;
  } catch (err) {
    return err.message;
  }
  assert.fail("expected the call to be refused");
}

test("a merger claims a queued merge and finishes it with one merge", async () => {
  const env = await setUp();
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/manager1', 'main', 'm1')`;
  const sub = await addSubagent(env, { branch: "apex/sub1", sha: "s1" });
  const merger = await addMerger(env);

  const claimed = JSON.parse(
    await claim(merger, { repository: "web", source: "apex/sub1", note: "resolving src/api.ts" })
  );
  assert.equal(claimed.merge.state, "merging");
  assert.equal(claimed.merge.mode, "git");
  assert.equal(claimed.merge.into, "apex/manager1");
  assert.equal(claimed.merge.claimedBy.agent, "Worker");
  assert.match(claimed.next, /finish_merge with state "merged"/);
  let row = await repoRow(sub, env.repositoryId);
  assert.equal(row.auto_merge_state, "merging");
  assert.equal(row.merge_claim_session_id, merger.sessionId);
  assert.equal(row.merge_note, "resolving src/api.ts");

  // The merger pushed the target branch: finish_merge takes that commit.
  await sql`update session_repositories set pushed_sha = 'merge1'
    where session_id = ${merger.sessionId} and repository_id = ${env.repositoryId}`;
  const answer = await finish(merger, { repository: "web", source: "apex/sub1", state: "merged" });
  assert.match(answer, /Merged apex\/sub1 into apex\/manager1 as merge1/);

  row = await repoRow(sub, env.repositoryId);
  assert.equal(row.auto_merge_state, "merged");
  assert.equal(row.auto_merge_sha, "merge1");
  assert.equal(row.merge_claim_session_id, null);
  const managerRow = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(managerRow.branch, "apex/manager1");
  assert.equal(managerRow.pushed_sha, "merge1");

  // The work is on the target: the platform doesn't merge it again.
  const github = fakeGitHub({});
  try {
    await pullRequests.sweepAutoMerges();
  } finally {
    github.restore();
  }
  assert.deepEqual(github.calls.map((c) => c.key), []);
});

test("one merger per branch: a second claim into the same target is refused", async () => {
  const env = await setUp();
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/manager1', 'main', 'm1')`;
  const first = await addSubagent(env, { branch: "apex/sub1", sha: "s1" });
  const second = await addSubagent(env, { branch: "apex/sub2", sha: "s2" });
  const mergerA = await addMerger(env, { agentName: "Worker A" });
  const mergerB = await addMerger(env, { agentName: "Worker B" });

  await claim(mergerA, { repository: "web", source: "apex/sub1", note: "src/api.ts" });
  const refused = await refusal(
    claim(mergerB, { repository: "web", source: "apex/sub2" })
  );
  assert.match(refused, /Worker A is merging apex\/sub1 into apex\/manager1/);
  assert.match(refused, /src\/api\.ts/);
  assert.equal((await repoRow(second, env.repositoryId)).auto_merge_state, "pending");

  // Another target is a different branch: no conflict.
  await sql`update session_repositories set auto_merge_into = 'apex/manager2'
    where session_id = ${second}`;
  const other = JSON.parse(
    await claim(mergerB, { repository: "web", source: "apex/sub2" })
  );
  assert.equal(other.merge.into, "apex/manager2");
  assert.equal((await repoRow(first, env.repositoryId)).auto_merge_state, "merging");
});

test("a claim's queue names the other merges into the same branch", async () => {
  const env = await setUp();
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/manager1', 'main', 'm1')`;
  await addSubagent(env, { branch: "apex/sub1", sha: "s1" });
  await addSubagent(env, { branch: "apex/sub2", sha: "s2" });
  const merger = await addMerger(env);

  const claimed = JSON.parse(await claim(merger, { repository: "web", source: "apex/sub1" }));
  assert.deepEqual(
    claimed.queue.map((entry) => entry.source),
    ["apex/sub2"]
  );
  assert.equal(claimed.queue[0].state, "pending");
});

test("finish_merge ready hands a default branch's merge back to ApexBuild", async () => {
  const env = await setUp({ autoMerge: true });
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/main1', 'main', 'm1')`;
  await dbModule.db().transaction((tx) =>
    pullRequests.queueAutoMergeForSession(tx, env.sessionId, env.workspaceId)
  );
  const merger = await addMerger(env, { branch: "apex/main1" });

  const claimed = JSON.parse(
    await claim(merger, { repository: "web", source: "apex/main1" })
  );
  assert.equal(claimed.merge.mode, "api");
  assert.match(claimed.next, /default branch/);
  // Pushing it is not an option: the platform merges it through GitHub.
  const refused = await refusal(
    finish(merger, { repository: "web", source: "apex/main1", state: "merged", sha: "x" })
  );
  assert.match(refused, /default branch/);

  const answer = await finish(merger, {
    repository: "web",
    source: "apex/main1",
    state: "ready",
    note: "resolved the conflict",
  });
  assert.match(answer, /Queued apex\/main1 into main/);
  const row = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(row.auto_merge_state, "pending");
  assert.equal(row.merge_claim_session_id, null);
  assert.equal(row.merge_note, "resolved the conflict");

  const github = fakeGitHub({ "POST /repos/acme/web/merges": [201, { sha: "merge-main" }] });
  try {
    await pullRequests.sweepAutoMerges();
  } finally {
    github.restore();
  }
  assert.deepEqual(github.calls.map((c) => c.key), ["POST /repos/acme/web/merges"]);
  assert.equal((await repoRow(env.sessionId, env.repositoryId)).auto_merge_state, "merged");
});

test("release_merge puts the claim back with its note", async () => {
  const env = await setUp();
  await addSubagent(env, { branch: "apex/sub1", sha: "s1" });
  const merger = await addMerger(env);
  const other = await addMerger(env, { agentName: "Worker Next" });

  await claim(merger, { repository: "web", source: "apex/sub1" });
  assert.match(
    await release(merger, {
      repository: "web",
      source: "apex/sub1",
      note: "src/api.ts needs the manager's decision",
    }),
    /queued again/
  );
  const released = await list(other, { state: "active" });
  assert.equal(JSON.parse(released).merges[0].state, "pending");
  assert.equal(JSON.parse(released).merges[0].claimedBy, null);

  // The next claim keeps the note it was given for.
  const claimed = JSON.parse(await claim(other, { repository: "web", source: "apex/sub1" }));
  assert.equal(claimed.merge.claimedBy.agent, "Worker Next");
  assert.equal(claimed.merge.claimedBy.note, "src/api.ts needs the manager's decision");
});

test("the sweeper never merges a claimed row, and requeues a stale claim", async () => {
  const env = await setUp();
  const sub = await addSubagent(env, { branch: "apex/sub1", sha: "s1" });
  const merger = await addMerger(env);
  await claim(merger, { repository: "web", source: "apex/sub1" });

  let github = fakeGitHub({});
  try {
    await pullRequests.sweepAutoMerges();
  } finally {
    github.restore();
  }
  assert.deepEqual(github.calls.map((c) => c.key), [], "a claimed merge is the agent's");
  assert.equal((await repoRow(sub, env.repositoryId)).auto_merge_state, "merging");

  // The claim ages out: the platform takes the row back.
  await sql`update session_repositories set merge_claim_at = now() - 1860000
    where merge_claim_session_id = ${merger.sessionId}`;
  github = fakeGitHub({
    "POST /repos/acme/web/merges": [404, { message: "Base does not exist" }],
    "POST /repos/acme/web/git/refs": [201, {}],
  });
  try {
    await pullRequests.sweepAutoMerges();
  } finally {
    github.restore();
  }
  assert.equal(github.calls.length, 2, "the stale claim was requeued and merged");
  const row = await repoRow(sub, env.repositoryId);
  assert.equal(row.auto_merge_state, "merged");
  assert.equal(row.merge_claim_session_id, null);
});

test("a claim ends when its run ends", async () => {
  const env = await setUp();
  const sub = await addSubagent(env, { branch: "apex/sub1", sha: "s1" });
  const merger = await addMerger(env);
  await claim(merger, { repository: "web", source: "apex/sub1" });

  await run((tx) => pullRequests.releaseMergeClaimsForSession(tx, merger.sessionId));
  const row = await repoRow(sub, env.repositoryId);
  assert.equal(row.auto_merge_state, "pending");
  assert.equal(row.merge_claim_session_id, null);
  assert.match(row.merge_note, /run ended/);
});

test("refusals say what to do instead", async () => {
  const env = await setUp();
  await addSubagent(env, { branch: "apex/sub1", sha: "s1" });
  const merger = await addMerger(env);

  assert.match(
    await refusal(claim(merger, { repository: "nope", source: "apex/sub1" })),
    /no repository named "nope"/
  );
  assert.match(
    await refusal(claim(merger, { repository: "web", source: "apex/unknown" })),
    /Nothing was pushed from a branch "apex\/unknown"/
  );
  // Finishing a merge nobody holds is refused, not written.
  assert.match(
    await refusal(finish(merger, { repository: "web", source: "apex/sub1", state: "merged" })),
    /claim it first with claim_merge/
  );
  await claim(merger, { repository: "web", source: "apex/sub1" });
  const other = await addMerger(env, { agentName: "Other" });
  assert.match(
    await refusal(finish(other, { repository: "web", source: "apex/sub1", state: "blocked" })),
    /Only its own run can finish it/
  );
});

test("list_merges filters by repository, target and state", async () => {
  const env = await setUp();
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/manager1', 'main', 'm1')`;
  await addSubagent(env, { branch: "apex/sub1", sha: "s1" });
  const ctx = toolContext(env, { sessionId: env.sessionId, agentName: "Manager" });

  const active = JSON.parse(await list(ctx));
  assert.equal(active.merges.length, 1);
  assert.equal(active.merges[0].source, "apex/sub1");
  assert.equal(active.merges[0].mode, "git");
  assert.equal(active.merges[0].session, "Worker: apex/sub1");

  assert.equal(JSON.parse(await list(ctx, { into: "main" })).merges.length, 0);
  assert.equal(JSON.parse(await list(ctx, { repository: "web", into: "apex/manager1" })).merges.length, 1);
  assert.equal(JSON.parse(await list(ctx, { state: "merged" })).merges.length, 0);
  assert.equal(JSON.parse(await list(ctx, { state: "all" })).merges.length, 1);
  assert.match(JSON.parse(await list(ctx, { repository: "other" })).note, /No merge matches/);
});

test("a conflict fixer holds its merge, and finishing it stops the retry", async () => {
  const env = await setUp();
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/manager4', 'main', 'm4')`;
  const sub = await addSubagent(env, { branch: "apex/sub4", sha: "s4", into: "apex/manager4" });

  let github = fakeGitHub({ "POST /repos/acme/web/merges": [409, { message: "Merge conflict" }] });
  try {
    await pullRequests.sweepAutoMerges();
  } finally {
    github.restore();
  }
  const conflicted = await repoRow(sub, env.repositoryId);
  assert.equal(conflicted.auto_merge_state, "conflict");
  assert.ok(conflicted.conflict_subagent_id, "a fixer was started");
  const [fixer] = await sql`select * from subagents where id = ${conflicted.conflict_subagent_id}`;
  // The fixer is the merge's holder: another merger can't take it.
  assert.equal(conflicted.merge_claim_session_id, fixer.session_id);
  const merger = await addMerger(env, { agentName: "Other" });
  const refused = await refusal(claim(merger, { repository: "web", source: "apex/sub4" }));
  assert.match(refused, /is resolving the conflict of apex\/sub4/);

  // The fixer merges into the target itself and pushes it (one merge).
  const fixerCtx = toolContext(env, {
    sessionId: fixer.session_id,
    agentName: "Worker",
    role: "worker",
  });
  await sql`update session_repositories set branch = 'apex/manager4', pushed_sha = 'merge4'
    where session_id = ${fixer.session_id} and repository_id = ${env.repositoryId}`;
  const answer = await finish(fixerCtx, {
    repository: "web",
    source: "apex/sub4",
    state: "merged",
  });
  assert.match(answer, /Merged apex\/sub4 into apex\/manager4 as merge4/);
  let row = await repoRow(sub, env.repositoryId);
  assert.equal(row.auto_merge_state, "merged");
  assert.equal(row.merge_claim_session_id, null);
  assert.equal((await repoRow(env.sessionId, env.repositoryId)).pushed_sha, "merge4");

  // Its run ends: the finished merge isn't queued again.
  await dbModule.db().transaction((tx) =>
    subagentsModule.finishSubagentRun(
      tx,
      { id: fixer.run_id, sessionId: fixer.session_id, trigger: "subagent" },
      "completed"
    )
  );
  row = await repoRow(sub, env.repositoryId);
  assert.equal(row.auto_merge_state, "merged", "no retry after the merger finished it");
  assert.equal(row.conflict_subagent_id, null);

  github = fakeGitHub({});
  try {
    await pullRequests.sweepAutoMerges();
  } finally {
    github.restore();
  }
  assert.deepEqual(github.calls.map((c) => c.key), []);
});

test("a push of the claimed branch keeps the claim, and ready merges what was pushed", async () => {
  const env = await setUp({ autoMerge: true });
  await sql`insert into session_repositories (session_id, repository_id, branch, base_branch, pushed_sha)
    values (${env.sessionId}, ${env.repositoryId}, 'apex/main1', 'main', 'm1')`;
  await dbModule.db().transaction((tx) =>
    pullRequests.queueAutoMergeForSession(tx, env.sessionId, env.workspaceId)
  );
  const manager = toolContext(env, { sessionId: env.sessionId, agentName: "Manager" });
  await claim(manager, { repository: "web", source: "apex/main1" });

  // The merger fixes its own branch's conflict: the push clears the result, as
  // it would for any new work, but not the claim it is merging under.
  await gitStore.recordGitState(
    { sessionId: env.sessionId },
    {
      repositories: [
        { repository: "web", branch: "apex/main1", baseBranch: "main", pushedSha: "m1-fixed" },
      ],
    }
  );
  let row = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(row.auto_merge_state, null);
  assert.equal(row.merge_claim_session_id, env.sessionId);
  const active = JSON.parse(await list(manager));
  assert.equal(active.merges.length, 1, "a claimed merge stays in the queue");

  assert.match(
    await finish(manager, {
      repository: "web",
      source: "apex/main1",
      state: "ready",
      note: "clean now",
    }),
    /Queued apex\/main1 into main/
  );
  row = await repoRow(env.sessionId, env.repositoryId);
  assert.equal(row.auto_merge_state, "pending");
  assert.equal(row.pushed_sha, "m1-fixed", "the merge is of the push, not the old commit");
  assert.equal(row.merge_claim_session_id, null);

  const github = fakeGitHub({ "POST /repos/acme/web/merges": [201, { sha: "merge-main" }] });
  try {
    await pullRequests.sweepAutoMerges();
  } finally {
    github.restore();
  }
  // The API merges the branch, whose head is what the merger pushed.
  assert.deepEqual(github.calls[0].body, {
    base: "main",
    head: "apex/main1",
    commit_message: "Merge apex/main1 into main",
  });
  assert.equal((await repoRow(env.sessionId, env.repositoryId)).auto_merge_state, "merged");
});
