import assert from "node:assert/strict";
import test from "node:test";
import { turnStats, usageSince } from "../src/cost.ts";

const usage = {
  input_tokens: 1000,
  cached_input_tokens: 400,
  cache_write_input_tokens: 100,
  output_tokens: 200,
  reasoning_output_tokens: 50,
};

const tokens = { input: 500, cacheRead: 400, cacheWrite: 100, output: 200 };

test("prices each input and output token once", () => {
  assert.deepEqual(turnStats("openai", "gpt-6.3-astra", usage), { tokens, costUsd: 0.01316 });
});

test("does not invent prices for unknown models or other providers", () => {
  assert.deepEqual(turnStats("openai", "unknown", usage), { tokens });
  assert.deepEqual(turnStats("opencode-go", "gpt-6.3-astra", usage), { tokens });
});

test("a resumed thread's usage counts from where the run began", () => {
  const total = { ...usage, input_tokens: 1500, output_tokens: 260 };
  assert.deepEqual(usageSince(total, usage), {
    input_tokens: 500,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 60,
    reasoning_output_tokens: 0,
  });
  assert.deepEqual(usageSince(total, undefined), total);
});
