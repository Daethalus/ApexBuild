// Pure helpers of a session's progress view: tool-call summaries, commits,
// test outcomes, and `since` event summaries. No database or server needed.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  summarizeProgressEvents,
  summarizeProgressTools,
  toolCallsOf,
} from "../src/server/session-progress-core.ts";

const tool = (id, name, state, input = {}, extra = {}) => ({
  id,
  name,
  state,
  input,
  ...extra,
});
const call = (messageId, value) => ({ messageId, tool: value });

test("tool progress counts calls, pushed commits, the latest test and truncates results", () => {
  const calls = [
    call("m1", tool("t1", "bash", "output-available", { command: "npm test" }, { output: "Tests: 3 passed" })),
    call("m1", tool("t2", "push_repository", "output-available", { repository: "app" }, { output: "Pushed 2 commits to feat (abc1234)." })),
    call("m2", tool("t3", "bash", "output-available", { command: "sleep 10" }, { output: "x".repeat(1_000), durationMs: 10_012 })),
    call("m2", tool("t4", "read_knowledge", "output-available", { article: "apex-mcp" }, { output: { body: "hello" } })),
  ];
  const summary = summarizeProgressTools(calls, { limit: 2 });
  assert.equal(summary.toolCalls, 4);
  assert.equal(summary.commits, 2);
  assert.deepEqual(summary.tests, { status: "passed", command: "npm test" });
  assert.equal(summary.recentTools.length, 2);
  assert.deepEqual(summary.recentTools.map((item) => item.id), ["t3", "t4"]);
  assert.equal(summary.recentTools[0].output.length, 400);
  assert.equal(summary.recentTools[0].durationMs, 10_012);
  assert.ok(!("durationMs" in summary.recentTools[1]), "an untimed call has no duration");
  assert.equal(summary.recentTools[1].output, '{"body":"hello"}');

  // A push without a "Pushed N commits" line still counts as one commit.
  const fallback = summarizeProgressTools(
    [call("m1", tool("t1", "push_repository", "output-available", { repository: "app" }, { output: "Pushed to feat." }))],
    { limit: 10 }
  );
  assert.equal(fallback.commits, 1);
});

test("the latest test outcome wins, and a failed or still-running test is reported", () => {
  const failed = summarizeProgressTools(
    [
      call("m1", tool("t1", "bash", "output-available", { command: "npm test" }, { output: "Tests: 3 passed" })),
      call("m2", tool("t2", "bash", "output-error", { command: "npm test" }, { errorText: "1 failed" })),
    ],
    { limit: 10 }
  );
  assert.deepEqual(failed.tests, { status: "failed", command: "npm test" });

  // The wrapper exited 0, but the output shows the failure.
  const masked = summarizeProgressTools(
    [call("m1", tool("t1", "bash", "output-available", { command: "npm test || true" }, { output: "Tests: 1 failed, 2 passed" }))],
    { limit: 10 }
  );
  assert.equal(masked.tests?.status, "failed");

  const running = summarizeProgressTools(
    [call("m1", tool("t1", "shell", "input-available", { command: "pytest -q" }))],
    { limit: 10 }
  );
  assert.deepEqual(running.tests, { status: "running", command: "pytest -q" });

  const none = summarizeProgressTools(
    [call("m1", tool("t1", "bash", "output-available", { command: "git status" }, { output: "clean" }))],
    { limit: 10 }
  );
  assert.equal(none.tests, null);
});

test("only tool ids after a cursor are shown when filtering the recent tools", () => {
  const calls = toolCallsOf([
    { id: "m1", tools: [tool("t1", "bash", "output-available", { command: "ls" })] },
    { id: "m2", tools: [tool("t2", "bash", "output-available", { command: "pwd" })] },
  ]);
  const summary = summarizeProgressTools(calls, { limit: 10, onlyIds: new Set(["t2"]) });
  assert.equal(summary.toolCalls, 2, "the total still covers the conversation");
  assert.deepEqual(summary.recentTools.map((item) => item.id), ["t2"]);
});

test("since events collapse streamed deltas and keep tool and message changes", () => {
  const at = (second) => new Date(`2026-12-19T20:31:${String(second).padStart(2, "0")}.000Z`);
  const rows = [
    { seq: 1, at: at(1), event: { type: "message-added", message: { id: "u1", role: "user", versions: ["Fix the tests"] } } },
    { seq: 2, at: at(2), event: { type: "reasoning-delta", messageId: "a1", delta: "Think " } },
    { seq: 3, at: at(3), event: { type: "reasoning-delta", messageId: "a1", delta: "more" } },
    { seq: 4, at: at(4), event: { type: "text-delta", messageId: "a1", delta: "Working" } },
    {
      seq: 5,
      at: at(5),
      event: {
        type: "tool-updated",
        messageId: "a1",
        tool: tool("t1", "bash", "input-available", { command: "npm test" }),
      },
    },
    {
      seq: 6,
      at: at(6),
      event: {
        type: "tool-updated",
        messageId: "a1",
        tool: tool("t1", "bash", "output-available", { command: "npm test" }, { output: "Tests: 3 passed", durationMs: 2_400 }),
      },
    },
    { seq: 7, at: at(7), event: { type: "agent-updated", agent: { manager: { step: "Reading the results" } } } },
    { seq: 8, at: at(8), event: { type: "message-finished", messageId: "a1" } },
  ];
  const summary = summarizeProgressEvents(rows);
  assert.equal(summary.processedSeq, 8);
  assert.equal(summary.more, false);
  assert.deepEqual(summary.events.map((event) => event.type), [
    "message-added",
    "reasoning-delta",
    "text-delta",
    "tool-updated",
    "tool-updated",
    "message-finished",
  ]);
  assert.equal(summary.events[1].seq, 3, "consecutive deltas keep the newest seq");
  assert.equal(summary.events[1].summary, "Thinking");
  assert.match(summary.events[4].summary, /Tool bash \(output-available, 2\.4s\): npm test/);
  assert.deepEqual([...summary.changedToolIds], ["t1"]);
});

test("event summaries stop at the cap and leave the rest for the next poll", () => {
  const rows = Array.from({ length: 4 }, (_, index) => ({
    seq: index + 1,
    at: new Date(2026, 11, 19, 20, 31, index),
    event: {
      type: "tool-updated",
      messageId: "a1",
      tool: tool(`t${index + 1}`, "bash", "input-available", { command: `cmd ${index + 1}` }),
    },
  }));
  const summary = summarizeProgressEvents(rows, 2);
  assert.equal(summary.events.length, 2);
  assert.equal(summary.more, true);
  assert.equal(summary.processedSeq, 2);
  assert.deepEqual([...summary.changedToolIds], ["t1", "t2"]);
});
