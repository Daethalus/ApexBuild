import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunnerEventBody } from "@apex/protocol/runner";
import type { RunStats } from "@apex/protocol/sessions";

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
  tracker.update({ tokens: 100, costUsd: 0.5 });
  tracker.update({ tokens: 150, costUsd: 0.75 });
  assert.deepEqual(stats(), { tokens: 150, costUsd: 0.75 }, "a runtime's numbers are running totals");

  tracker.beginAttempt();
  tracker.update({ step: "Thinking" });
  assert.deepEqual(stats(), { tokens: 150, costUsd: 0.75 });
  tracker.update({ tokens: 10 });
  assert.deepEqual(stats(), { tokens: 160, costUsd: 0.75 }, "a runtime without prices adds no cost");
});
