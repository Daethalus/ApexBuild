// Rate limits wait instead of ending the run the first time a provider says
// "too many requests" (agent-pi/README.md, "Agent setup").
import assert from "node:assert/strict";
import { test } from "node:test";

import { retryDelayMs } from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

import {
  formatDelay,
  isRateLimit,
  MAX_RETRIES,
  outlastsRetries,
  pacedRetries,
  requestedDelay,
  RETRY_BUDGET_MS,
  RETRY_SETTINGS,
  retryDelay,
  retrySettings,
  retryStep,
} from "../src/retry.ts";

test("a run's session retries transient errors for about nine minutes", () => {
  const retry = SettingsManager.inMemory({ retry: RETRY_SETTINGS }).getRetrySettings();
  assert.deepEqual(retry, {
    enabled: true,
    maxRetries: 12,
    baseDelayMs: 5_000,
    maxAgentDelayMs: 60_000,
  });

  // Short waits first, so a blip recovers quickly, then a minute each.
  const waits = Array.from({ length: MAX_RETRIES }, (_, i) => retryDelay(i + 1, 0, () => 0.5));
  assert.deepEqual(waits.slice(0, 5), [5_000, 10_000, 20_000, 40_000, 60_000]);
  assert.equal(waits.at(-1), 60_000);
  const total = waits.reduce((sum, ms) => sum + ms, 0);
  assert.ok(total >= 9 * 60_000, `only ${total} ms of waiting`);
  assert.equal(RETRY_BUDGET_MS, total);
});

test("Pi also retries the HTTP request, waiting out a short retry-after", () => {
  const provider = SettingsManager.inMemory({ retry: RETRY_SETTINGS }).getProviderRetrySettings();
  assert.equal(provider.maxRetries, 2);
  assert.equal(provider.maxRetryDelayMs, 20_000);
  // The per-turn waits still carry it, so jittering them doesn't turn it off.
  assert.deepEqual(retrySettings(1_234).provider, RETRY_SETTINGS.provider);
});

test("a wait the provider asked for is honoured, up to a minute", () => {
  // Never back before the provider said; stretched apart, not shortened.
  assert.equal(retryDelay(1, 45_000, () => 0), 45_000);
  assert.equal(retryDelay(1, 45_000, () => 0.999_999), 56_250);
  // Already longer than the ask: the schedule stands.
  assert.equal(retryDelay(5, 30_000, () => 0.5), 60_000);
  // A longer ask waits a minute, then asks the provider again.
  assert.equal(retryDelay(1, 5 * 60_000, () => 0), 60_000);
});

test("Pi's message for a long retry-after is read", () => {
  const message =
    "Server requested 45s retry delay (max: 20s). 429 status code (no body)";
  assert.equal(requestedDelay(message), 45_000);
  assert.equal(requestedDelay("429 Rate limit exceeded"), undefined);
  assert.equal(outlastsRetries(message), false);
  assert.equal(
    outlastsRetries("Server requested 3600s retry delay (max: 20s). 429 status code (no body)"),
    true
  );
});

test("each wait is jittered by up to a quarter", () => {
  assert.equal(retryDelay(1, 0, () => 0), 3_750);
  assert.equal(retryDelay(1, 0, () => 0.999_999), 6_250);
  assert.equal(retryDelay(9, 0, () => 0), 45_000);
  assert.equal(retryDelay(9, 0, () => 0.999_999), 75_000);
  // Two runs throttled together come back apart.
  const a = retryDelay(3, 0, () => 0.1);
  const b = retryDelay(3, 0, () => 0.9);
  assert.ok(b - a >= 7_000, `${a} and ${b}`);
});

test("Pi waits exactly the paced delay, whatever the attempt", () => {
  for (const attempt of [1, 2, 5, 12]) {
    assert.equal(retryDelayMs(retrySettings(12_345), attempt), 12_345);
  }
  assert.equal(retrySettings(12_345).maxRetries, MAX_RETRIES);
});

test("the pacer follows Pi's count of retries in a row", () => {
  const applied: number[] = [];
  const settings = {
    applyOverrides(overrides: { retry?: { baseDelayMs?: number } }) {
      applied.push(overrides.retry!.baseDelayMs!);
    },
  };
  // The attempt number stands in for its wait.
  const pacer = pacedRetries(settings as never, (attempt) => attempt);
  pacer.failed();
  pacer.scheduled(1);
  pacer.failed();
  pacer.scheduled(2);
  pacer.failed();
  pacer.scheduled(3);
  pacer.ended(); // the third retry went through
  pacer.failed();
  assert.deepEqual(applied, [1, 2, 3, 1]);
});

test("the pacer waits what the provider asked, and gives up on a quota", () => {
  const applied: unknown[] = [];
  const settings = {
    applyOverrides(overrides: { retry?: unknown }) {
      applied.push(overrides.retry);
    },
  };
  const pacer = pacedRetries(settings as never, (attempt, requestedMs) => requestedMs ?? attempt);
  pacer.failed("Server requested 45s retry delay (max: 20s). 429 status code (no body)");
  assert.equal((applied[0] as { baseDelayMs: number }).baseDelayMs, 45_000);
  pacer.failed("Server requested 7200s retry delay (max: 20s). 429 status code (no body)");
  assert.deepEqual(applied[1], { enabled: false });
  // The next failure retries again.
  pacer.failed("429 Rate limit exceeded");
  assert.equal((applied[2] as { enabled: boolean }).enabled, true);
});

test("the provider's rate-limit wordings are recognised", () => {
  for (const message of [
    "RateLimit.Exceeded\nRate limit exceeded. Please try again later.",
    '429 {"type":"error","error":{"type":"RateLimit.Exceeded","message":"Rate limit exceeded."}}',
    "rate_limit_error: Number of requests exceeded your rate limit.",
    "Too many requests",
  ]) {
    assert.equal(isRateLimit(message), true, message);
  }
  for (const message of [
    "Monthly usage limit reached. Your allowance resets on Monday.",
    "4294967295 tokens used",
    "stream ended before message_stop",
    "invalid_request_error: max_tokens: 1024",
  ]) {
    assert.equal(isRateLimit(message), false, message);
  }
});

test("the agent panel shows why and how long it waits", () => {
  assert.equal(
    retryStep({
      attempt: 3,
      maxAttempts: 12,
      delayMs: 65_000,
      errorMessage: "RateLimit.Exceeded",
    }),
    "Rate limited; retrying in 1m 5s (3/12)"
  );
  assert.equal(
    retryStep({
      attempt: 2,
      maxAttempts: 12,
      delayMs: 4_000,
      errorMessage: "stream ended before message_stop",
    }),
    "Retrying in 4s (2/12)"
  );
});

test("delays read as seconds or minutes", () => {
  assert.equal(formatDelay(500), "1s");
  assert.equal(formatDelay(40_000), "40s");
  assert.equal(formatDelay(60_000), "1m");
  assert.equal(formatDelay(90_000), "1m 30s");
});
