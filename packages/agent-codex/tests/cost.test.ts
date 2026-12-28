import assert from "node:assert/strict";
import test from "node:test";
import { turnStats } from "../src/cost.ts";

const usage = {
  input_tokens: 1000,
  cached_input_tokens: 400,
  cache_write_input_tokens: 100,
  output_tokens: 200,
  reasoning_output_tokens: 50,
};

test("prices each input and output token once", () => {
  assert.deepEqual(turnStats("openai", "gpt-6.3-astra", usage), { tokens: 1200, costUsd: 0.01316 });
});

test("does not invent prices for unknown models or other providers", () => {
  assert.deepEqual(turnStats("openai", "unknown", usage), { tokens: 1200 });
  assert.deepEqual(turnStats("opencode-go", "gpt-6.3-astra", usage), { tokens: 1200 });
});
