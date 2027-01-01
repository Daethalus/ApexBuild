// Which saved runtime transcript a new run continues.
// Pure: candidates as `resumeForRun` reads them, newest first.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { chooseResume } from "../src/server/transcripts.ts";

const candidate = (runId, status, historyIds, addedIds, error = null) => ({
  runId,
  runtime: "claude-agent-sdk",
  status,
  error,
  historyIds,
  addedIds,
});

test("the next turn continues the last run, with only the new message new", () => {
  const runs = [candidate("run-2", "completed", ["u1", "a1", "u2"], ["a2"]), candidate("run-1", "completed", ["u1"], ["a1"])];
  assert.deepEqual(chooseResume(runs, ["u1", "a1", "u2", "a2", "u3"]), {
    runId: "run-2",
    runtime: "claude-agent-sdk",
    covered: 4,
  });
});

test("reports delivered with the user's message come after what the transcript holds", () => {
  const runs = [candidate("run-1", "completed", ["u1"], ["a1"])];
  assert.equal(chooseResume(runs, ["u1", "a1", "report", "u2"])?.covered, 2);
});

test("regenerating a finished reply starts from the turn before it", () => {
  // run-2's reply was removed; run-1 is what run-2 continued.
  const runs = [candidate("run-2", "completed", ["u1", "a1", "u2"], []), candidate("run-1", "completed", ["u1"], ["a1"])];
  assert.deepEqual(chooseResume(runs, ["u1", "a1", "u2"]), {
    runId: "run-1",
    runtime: "claude-agent-sdk",
    covered: 2,
  });
});

test("retrying a reply that failed continues the failed attempt", () => {
  const runs = [
    candidate("run-2", "failed", ["u1", "a1", "u2"], [], "429 rate limited"),
    candidate("run-1", "completed", ["u1"], ["a1"]),
  ];
  assert.deepEqual(chooseResume(runs, ["u1", "a1", "u2"]), {
    runId: "run-2",
    runtime: "claude-agent-sdk",
    covered: 3,
    retry: { error: "429 rate limited" },
  });
});

test("retrying a reply the user stopped continues it too", () => {
  const runs = [candidate("run-1", "cancelled", ["u1"], [])];
  assert.deepEqual(chooseResume(runs, ["u1"])?.retry, { error: "it was stopped" });
  const lost = [candidate("run-1", "failed", ["u1"], [])];
  assert.deepEqual(chooseResume(lost, ["u1"])?.retry, {});
});

test("a new message after a failed reply continues the failed run as a normal turn", () => {
  const runs = [candidate("run-2", "failed", ["u1", "a1", "u2"], ["a2"], "boom")];
  assert.deepEqual(chooseResume(runs, ["u1", "a1", "u2", "a2", "u3"]), {
    runId: "run-2",
    runtime: "claude-agent-sdk",
    covered: 4,
  });
});

test("what the user sent while the run worked is part of its transcript", () => {
  const runs = [candidate("run-1", "completed", ["u1"], ["a1", "u2", "a2"])];
  assert.equal(chooseResume(runs, ["u1", "a1", "u2", "a2", "u3"])?.covered, 4);
  // Its last reply was removed for another try. A finished run's transcript
  // holds that reply, so it doesn't fit; one that stopped goes on.
  const stopped = [candidate("run-1", "failed", ["u1"], ["a1", "u2"], "boom")];
  assert.equal(chooseResume([candidate("run-1", "completed", ["u1"], ["a1", "u2"])], ["u1", "a1", "u2"]), undefined);
  assert.deepEqual(chooseResume(stopped, ["u1", "a1", "u2"]), {
    runId: "run-1",
    runtime: "claude-agent-sdk",
    covered: 3,
    retry: { error: "boom" },
  });
});

test("a transcript the conversation no longer matches is never continued", () => {
  // The transcript's reply is gone and its run finished, and nothing older is left.
  assert.equal(chooseResume([candidate("run-1", "completed", ["u1"], [])], ["u1"]), undefined);
  // A different conversation.
  assert.equal(chooseResume([candidate("run-1", "completed", ["x1"], ["x2"])], ["u1", "a1", "u2"]), undefined);
  // A failed run's retry needs the very same prompt.
  assert.equal(chooseResume([candidate("run-1", "failed", ["u1", "a1", "u2"], [])], ["u1", "a1", "u3"]), undefined);
  assert.equal(chooseResume([], ["u1"]), undefined);
});
