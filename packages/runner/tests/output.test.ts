import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunnerEventBody } from "@apex/protocol/runner";
import { NO_TOKENS, type RunStats } from "@apex/protocol/sessions";

import { AgentTracker } from "../src/output.ts";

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
