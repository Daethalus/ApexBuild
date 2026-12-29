import type { Usage } from "@openai/codex-sdk";

import type { RunStats } from "@apex/protocol/sessions";

import type { ProviderChoice } from "./catalog.ts";

// Standard USD per million tokens from @earendil-works/pi-ai 1.10.0's OpenAI
// catalog. A turn can span multiple requests, so its aggregate input cannot
// determine per-request long-context tiers. This estimates API cost, not billing.
type Rates = [input: number, read: number, write: number, output: number];
const rates = new Map<string, Rates>([
  ["gpt-6.3-astra", [8, 0.4, 10, 40]],
  ["gpt-6.2-astra", [8, 0.4, 10, 40]],
  ["gpt-6.2-sol", [2, 0.1, 2.5, 10]],
  ["gpt-6.1-sol", [2, 0.1, 2.5, 10]],
  ["gpt-6.1-terra", [1, 0.05, 1.25, 5]],
  ["gpt-6-astra", [10, 1, 12.5, 50]],
  ["gpt-6-sol", [2, 0.2, 2.5, 10]],
  ["gpt-6-luna", [0.1, 0.01, 0.125, 0.5]],
  ["gpt-5.6-sol", [4, 0.4, 5, 20]],
  ["gpt-5.6-terra", [2, 0.2, 2.5, 12]],
  ["gpt-5.6-luna", [0.2, 0.02, 0.25, 1.2]],
  ["gpt-5.5", [5, 0.5, 0, 30]],
]);

/** What was used since `before`: Codex counts a thread from its start, also when a later run resumes it. */
export function usageSince(total: Usage, before: Usage | undefined): Usage {
  const since = (key: keyof Usage) => Math.max(0, (total[key] ?? 0) - (before?.[key] ?? 0));
  return {
    input_tokens: since("input_tokens"),
    cached_input_tokens: since("cached_input_tokens"),
    cache_write_input_tokens: since("cache_write_input_tokens"),
    output_tokens: since("output_tokens"),
    reasoning_output_tokens: since("reasoning_output_tokens"),
  };
}

export function turnStats(provider: ProviderChoice["id"], model: string, usage: Usage): RunStats {
  // Cache reads and writes are subsets of input; output already includes reasoning.
  const cacheRead = usage.cached_input_tokens ?? 0;
  const cacheWrite = usage.cache_write_input_tokens ?? 0;
  const tokens = {
    input: Math.max(0, usage.input_tokens - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: usage.output_tokens,
  };
  const price = provider === "openai" && rates.get(model);
  if (!price) return { tokens };

  const [input, read, write, output] = price;
  const costUsd =
    (tokens.input * input + cacheRead * read + cacheWrite * write + tokens.output * output) / 1_000_000;
  return { tokens, costUsd };
}
