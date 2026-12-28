// GitHub Actions through GitHub's API (`github-actions.ts`): which workflows a
// commit starts, how its runs count, and the part of a log that is kept.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  excerptOf,
  failedJobs,
  jobLogExcerpt,
  listWorkflowRuns,
  triggersOf,
  workflowTriggers,
} from "../src/server/github-actions.ts";

const auth = { token: "secret" };
const web = { owner: "acme", repo: "web" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test("a workflow's triggers are read in every form of `on:`", () => {
  const both = { push: true, pullRequest: true };
  const push = { push: true, pullRequest: false };
  const none = { push: false, pullRequest: false };
  assert.deepEqual(triggersOf("name: CI\non: push\njobs: {}"), push);
  assert.deepEqual(triggersOf("on: [push, pull_request]\n"), both);
  assert.deepEqual(triggersOf("on: [\n  push,\n  pull_request,\n]\njobs:\n"), both);
  assert.deepEqual(triggersOf("on:\n- push\n- pull_request\njobs:\n"), both);
  assert.deepEqual(triggersOf('"on":\r\n  pull_request:\r\n    branches: [main]\r\n  push:\r\n'), both);
  assert.deepEqual(triggersOf("on: pull_request_target\n"), { push: false, pullRequest: true });
  assert.deepEqual(triggersOf("on: pull_request_review\n"), none);
  // Names inside a trigger, in comments and in the jobs aren't triggers.
  assert.deepEqual(
    triggersOf("on:\n  # push\n  workflow_dispatch: # pull_request\n    inputs:\n      push:\n        type: boolean\njobs:\n  push: {}\n"),
    none
  );
  assert.deepEqual(triggersOf("name: nothing\n"), none);
});

test("a commit's triggers are those of all its workflow files", async () => {
  const files = { "ci.yml": "on: push\n", "pr.yaml": "on: pull_request\n", "README.md": "on: push" };
  const seen = [];
  const fetch = async (url) => {
    seen.push(`${url.pathname}${url.search}`);
    const name = url.pathname.split("/workflows/")[1];
    return json(
      name ? { content: Buffer.from(files[name]).toString("base64") } : Object.keys(files).map((name) => ({ name }))
    );
  };
  assert.deepEqual(await workflowTriggers(auth, { ...web, sha: "abc" }, { fetch }), { push: true, pullRequest: true });
  assert.deepEqual(seen.sort(), [
    "/repos/acme/web/contents/.github/workflows/ci.yml?ref=abc",
    "/repos/acme/web/contents/.github/workflows/pr.yaml?ref=abc",
    "/repos/acme/web/contents/.github/workflows?ref=abc",
  ]);
  const missing = async () => json({ message: "Not Found" }, 404);
  assert.deepEqual(await workflowTriggers(auth, { ...web, sha: "abc" }, { fetch: missing }), {
    push: false,
    pullRequest: false,
  });
});

const run = (id, workflow_id, event, status, conclusion = null, more = {}) => ({
  id, workflow_id, event, status, conclusion, name: `W${workflow_id}`, html_url: `https://github.com/r/${id}`, run_attempt: 1, ...more,
});
const runsOf = (...workflow_runs) =>
  listWorkflowRuns(auth, { ...web, sha: "abc", branch: "apex/1" }, { fetch: async () => json({ workflow_runs }) });

test("only the latest run of a workflow and event counts", async () => {
  const states = async (...runs) => (await runsOf(...runs)).map((r) => [r.id, r.status]);
  assert.deepEqual(
    await states(
      run(1, 1, "push", "completed", "failure"),
      run(5, 1, "push", "completed", "success"),
      run(2, 1, "pull_request", "in_progress"),
      run(3, 2, "push", "completed", "skipped"),
      run(4, 3, "push", "completed", "timed_out")
    ),
    [[2, "running"], [5, "passed"], [3, "passed"], [4, "failed"]]
  );
  // `cancel-in-progress` across events: the pull request's run replaced the push's.
  assert.deepEqual(
    await states(run(1, 1, "push", "completed", "cancelled"), run(2, 1, "pull_request", "completed", "success")),
    [[2, "passed"]]
  );
  // Cancelled by a person, with nothing in its place: it didn't pass.
  assert.deepEqual(await states(run(1, 1, "push", "completed", "cancelled")), [[1, "failed"]]);
});

test("a token that can't read Actions is told apart from trouble on the way", async () => {
  const failing = (status, headers = {}) =>
    listWorkflowRuns(auth, { ...web, sha: "a", branch: "b" }, {
      fetch: async () => new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), { status, headers }),
    });
  await assert.rejects(failing(403), { reason: "permissions" });
  await assert.rejects(failing(404), { reason: "permissions" });
  await assert.rejects(failing(403, { "x-ratelimit-remaining": "0" }), { status: 429, reason: undefined });
  await assert.rejects(failing(503), { status: 502, reason: undefined });
});

test("a failed run names its failed jobs and their first failed step", async () => {
  const jobs = [
    { id: 1, name: "lint", status: "completed", conclusion: "success", html_url: "u1", steps: [] },
    {
      id: 2, name: "test", status: "completed", conclusion: "failure", html_url: "u2",
      steps: [
        { name: "Set up", status: "completed", conclusion: "success", completed_at: "2026-01-01T00:00:01Z" },
        { name: "Run tests", status: "completed", conclusion: "failure", completed_at: "2026-01-01T00:00:09Z" },
        { name: "Upload", status: "completed", conclusion: "failure", completed_at: "2026-01-01T00:00:10Z" },
      ],
    },
    { id: 3, name: "deploy", status: "completed", conclusion: "cancelled", html_url: "u3", steps: [] },
  ];
  assert.deepEqual(await failedJobs(auth, { ...web, runId: 7 }, { fetch: async () => json({ jobs }) }), [
    { id: 2, name: "test", url: "u2", step: "Run tests", stepEndedAt: "2026-01-01T00:00:09Z" },
  ]);
});

const line = (second, text) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.1234567Z ${text}`;

test("a log's excerpt ends at the failed step's error", async () => {
  const log = [
    line(1, "##[group]Run npm test"),
    line(1, "npm test"),
    line(1, "##[endgroup]"),
    line(3, "\u001b[31mnot ok\u001b[0m 1 - adds numbers"),
    line(4, "##[error]Process completed with exit code 1."),
    line(4, "Post job cleanup."),
    line(8, "##[error]No files were found to upload"),
  ];
  assert.equal(
    await excerptOf(log, "2026-01-01T00:00:04Z"),
    "Run npm test\nnpm test\n\nnot ok 1 - adds numbers\nError: Process completed with exit code 1."
  );
  // Without the step's time, the last error is the best guess.
  assert.match(await excerptOf(log, null), /No files were found to upload$/);
  assert.equal(await excerptOf([line(1, "only text")], null), "only text");
  assert.equal(await excerptOf([], null), null);
});

test("a long log is cut to what comes right before the error", async () => {
  const log = Array.from({ length: 50_000 }, (_, i) => line(1, `line ${i} ${"x".repeat(80)}`));
  log.push(line(2, "##[error]boom"));
  const excerpt = await excerptOf(log, null);
  assert.ok(excerpt.length <= 5_002, String(excerpt.length));
  assert.match(excerpt, /^…\nline \d+ x+\n/);
  assert.match(excerpt, /line 49999 x+\nError: boom$/);
});

test("the log storage GitHub redirects to never gets the token", async () => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push([url.host, init.headers?.Authorization]);
    return url.host === "api.github.com"
      ? new Response(null, { status: 302, headers: { location: "https://logs.example.com/job?sig=1" } })
      : new Response(`${line(1, "##[error]boom")}\n`);
  };
  assert.equal(await jobLogExcerpt(auth, { ...web, jobId: 5 }, { fetch }), "Error: boom");
  assert.deepEqual(requests, [["api.github.com", "Bearer secret"], ["logs.example.com", undefined]]);
  // The log is gone.
  assert.equal(await jobLogExcerpt(auth, { ...web, jobId: 5 }, { fetch: async () => json({}, 410) }), null);
});
