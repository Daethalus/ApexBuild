import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunnerEventBody } from "@apex/protocol/runner";
import { type ChatTool, NO_TOKENS, type RunStats } from "@apex/protocol/sessions";

import { AgentTracker, ReplyWriter } from "../src/output.ts";

test("a run's usage includes the attempts that failed before it", () => {
  const events: RunnerEventBody[] = [];
  const tracker = new AgentTracker("Manager", (event) => events.push(event));
  const stats = (): RunStats | undefined => {
    const last = events.at(-1);
    return last?.type === "agent-updated" ? last.agent.manager.stats : undefined;
  };

  tracker.beginAttempt();
  tracker.update({ step: "Thinking" });
  assert.deepEqual(stats(), {}, "nothing is made up before the runtime reports it");
  const tokens = (input: number, output: number) => ({ ...NO_TOKENS, input, output });
  tracker.update({ tokens: tokens(90, 10), costUsd: 0.5, context: { tokens: 100, window: 1000 } });
  tracker.update({ tokens: tokens(130, 20), costUsd: 0.75, context: { tokens: 50, window: 1000 }, compactions: 1 });
  const first = { tokens: tokens(130, 20), costUsd: 0.75, context: { tokens: 50, window: 1000 }, compactions: 1 };
  assert.deepEqual(stats(), first, "a runtime's numbers are running totals");
  const reported = events.length;
  tracker.update({ tokens: tokens(130, 20) });
  assert.equal(events.length, reported, "nothing new isn't reported");

  tracker.beginAttempt();
  tracker.update({ step: "Thinking" });
  assert.deepEqual(stats(), first);
  tracker.update({ tokens: tokens(8, 2), context: { tokens: 10 }, compactions: 1 });
  assert.deepEqual(
    stats(),
    { tokens: tokens(138, 22), costUsd: 0.75, context: { tokens: 10 }, compactions: 2 },
    "a runtime without prices adds no cost, and each attempt has a context of its own"
  );
});

test("a tool call is timed from its start to its result", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const latest = new Map<string, ChatTool>();
  const reply = new ReplyWriter((event) => {
    if (event.type === "tool-updated") latest.set(event.tool.id, event.tool);
  });
  const call = (id: string) => reply.tool({ id, name: "Bash", state: "input-available", input: {} });

  // Its input took a while to write: that isn't the call's time.
  reply.tool({ id: "slow", name: "Bash", state: "input-streaming", input: {} });
  t.mock.timers.tick(5_000);
  call("slow");
  reply.toolStarted("slow");
  t.mock.timers.tick(100);
  call("quick");
  reply.toolStarted("quick");
  assert.equal(latest.get("slow")?.durationMs, undefined, "nothing while it runs");
  t.mock.timers.tick(20);
  reply.toolResult("quick", "ok", false);
  // Codex repeats a running call: the first start counts.
  reply.toolStarted("slow");
  t.mock.timers.tick(1_000);
  reply.toolResult("slow", "no such file", true);
  assert.equal(latest.get("quick")?.durationMs, 20, "calls side by side are timed apart");
  assert.equal(latest.get("slow")?.durationMs, 1_120);
  assert.equal(latest.get("slow")?.state, "output-error", "a failed call has a time too");

  call("unknown");
  t.mock.timers.tick(50);
  reply.toolResult("unknown", "ok", false);
  assert.ok(!("durationMs" in latest.get("unknown")!), "no start, no made-up time");

  call("cut-off");
  reply.toolStarted("cut-off");
  t.mock.timers.tick(300);
  reply.finish();
  assert.equal(latest.get("cut-off")?.errorText, "Interrupted.");
  assert.equal(latest.get("cut-off")?.durationMs, 300);
});

test("a message the agent reads while it works splits the reply", () => {
  const events: RunnerEventBody[] = [];
  const read: string[] = [];
  const reply = new ReplyWriter((event) => events.push(event), (id) => read.push(id));
  const call = (id: string) => reply.tool({ id, name: "Bash", state: "input-available", input: {} });
  /** Each message's events, by the order the messages came in. */
  const story = () => {
    const names = new Map<string, string>();
    return events.map((event) => {
      if (event.type === "user-message-read") return `read ${event.messageId}`;
      assert.ok("messageId" in event);
      const name = names.get(event.messageId) ?? `reply ${names.size + 1}`;
      names.set(event.messageId, name);
      if (event.type === "text-delta") return `${name}: ${event.delta}`;
      if (event.type === "tool-updated") return `${name}: ${event.tool.id} ${event.tool.state}`;
      return `${name}: ${event.type}`;
    });
  };

  reply.text("Before.");
  call("slow");
  reply.userMessageRead("one");
  reply.userMessageRead("two");
  assert.deepEqual(read, ["one", "two"]);
  reply.text("After.");
  reply.toolResult("slow", "done", false);
  call("cut-off");
  reply.finish();
  reply.userMessageRead("late");
  assert.deepEqual(read, ["one", "two"], "nothing is read after the end");

  assert.deepEqual(story(), [
    "reply 1: message-start",
    "reply 1: Before.",
    "reply 1: slow input-available",
    "reply 1: message-finish",
    "read one",
    "read two",
    "reply 2: message-start",
    "reply 2: After.",
    "reply 1: slow output-available",
    "reply 2: cut-off input-available",
    "reply 2: cut-off output-error",
    "reply 2: message-finish",
  ]);
});

test("reading a message before writing anything counts as a start", () => {
  const events: RunnerEventBody[] = [];
  const reply = new ReplyWriter((event) => events.push(event));
  assert.equal(reply.started, false);
  reply.userMessageRead("one");
  assert.equal(reply.started, true, "another runtime must not start over: the message is in the conversation");
  assert.deepEqual(events, [{ type: "user-message-read", messageId: "one" }], "no empty message is left behind");
});
