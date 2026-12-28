// What Claude Code answers about the plan's limits comes from an API its SDK
// calls experimental: whatever shape it has, the result is a usage or a reason.
// The real Claude Code is asked in apps/server/tests/computer-usage.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { claudePlanUsage } from "../src/model-usage.ts";

const account = { apiProvider: "firstParty" };
const plan = { subscription_type: "max", rate_limits_available: true };
const state = (usage: unknown, from: unknown = account) => claudePlanUsage({ usage, account: from }).state;

test("the plan's windows, those per model and extra usage", () => {
  const usage = claudePlanUsage({
    account,
    usage: {
      ...plan,
      rate_limits: {
        five_hour: { utilization: 100, resets_at: "2027-01-01T00:00:00Z" },
        seven_day: { utilization: null, resets_at: null },
        seven_day_opus: null,
        model_scoped: [{ display_name: "Opus", utilization: 30, resets_at: null }],
        extra_usage: { is_enabled: true, utilization: 5 },
      },
    },
  });
  assert.deepEqual([usage.state, usage.source, usage.plan], ["ok", "computer", "Claude subscription"]);
  assert.deepEqual(
    usage.windows.map(({ label, percent, limited }) => [label, percent, limited]),
    [["5-hour", 100, true], ["Weekly · Opus", 30, false], ["Extra usage", 5, false]]
  );
});

test("no API, or another shape: unavailable, never a wrong claim about the sign-in", () => {
  assert.equal(claudePlanUsage(null).state, "error");
  for (const usage of [undefined, null, "text", [], {}, { limits: {} }]) assert.equal(state(usage), "error");
  for (const rate_limits of [null, "text", 5, []]) assert.equal(state({ ...plan, rate_limits }), "error");
  assert.deepEqual([state({ ...plan, rate_limits: {} }), state({ ...plan, rate_limits: { five_hour: "x" } })], ["ok", "ok"]);
});

test("without a subscription: signed out, or billed per token", () => {
  const none = { subscription_type: null, rate_limits_available: false, rate_limits: null };
  assert.equal(state(none, { tokenSource: "none", apiProvider: "firstParty" }), "not-configured");
  assert.equal(state(none, undefined), "not-configured");
  assert.equal(state(none, { tokenSource: "none", apiKeySource: "/login managed key" }), "no-limits");
});
