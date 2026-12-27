// Waiting out a provider's rate limit instead of ending the run with it.
//
// Pi retries a failed model request by itself, but its defaults give up after
// three attempts (2 s, 4 s and 8 s), long before a per-minute rate limit
// resets; the run then fails with the provider's "rate limit exceeded" text.
// Here the budget is about nine minutes. Pi still fails at once on the limits
// that waiting cannot clear — OpenCode Go's usage limits and quota or billing
// errors — because its classifier never retries those.
//
// Pi has a second, lower retry too, off unless configured: it repeats the
// HTTP request itself on a 408, 409, 429 or 5xx, waiting what the provider's
// `retry-after` header asks. Here it gets two tries and waits up to 20 s
// unseen (Pi reports nothing while it waits), so a short throttle is waited
// out exactly as long as the provider said. A longer ask fails the request
// with Pi's "Server requested 45s retry delay" and comes back to the retries
// above, which the agent panel shows: they wait at least that long, up to
// their minute, and give up at once when the provider asks for more than all
// of them together, a quota rather than a throttle.
//
// The waits are jittered. Every run on a worker shares the workspace's
// provider key, so a throttle tends to hit several runs at the same moment;
// with Pi's fixed schedule they would all come back at the same moment too,
// and be throttled again together until each ran out of retries.
import type { RetrySettings, SettingsManager } from "@earendil-works/pi-coding-agent";

/** Retries in a row before the run fails: about nine minutes of waiting. */
export const MAX_RETRIES = 12;
const FIRST_DELAY_MS = 5_000;
const MAX_DELAY_MS = 60_000;
/** HTTP-level retries of one request, before the session retries the turn. */
const PROVIDER_RETRIES = 2;
/** The longest `retry-after` those wait out unseen; longer asks go to the session. */
const PROVIDER_MAX_DELAY_MS = 20_000;
/** Each wait is its nominal length ± this share, so runs drift apart. */
const JITTER = 0.25;

/**
 * Pi's auto-retry policy for a run's session, before jitter: 5 s, 10 s, 20 s,
 * 40 s and a minute each after that, twelve retries in a row (about nine
 * minutes of waiting). A rate limit that resets within minutes recovers; one
 * that needs hours (a subscription or daily quota) is reported instead of
 * retried. {@link pacedRetries} jitters each wait on top of it.
 */
export const RETRY_SETTINGS = {
  enabled: true,
  maxRetries: MAX_RETRIES,
  baseDelayMs: FIRST_DELAY_MS,
  maxAgentDelayMs: MAX_DELAY_MS,
  provider: { maxRetries: PROVIDER_RETRIES, maxRetryDelayMs: PROVIDER_MAX_DELAY_MS },
} satisfies RetrySettings;

/** The nominal wait before retry `attempt` (1-based), before jitter. */
function nominalDelay(attempt: number) {
  return Math.min(FIRST_DELAY_MS * 2 ** Math.max(0, attempt - 1), MAX_DELAY_MS);
}

/** Every wait of a streak, end to end: about nine minutes. */
export const RETRY_BUDGET_MS = Array.from({ length: MAX_RETRIES }, (_, i) =>
  nominalDelay(i + 1)
).reduce((sum, ms) => sum + ms, 0);

/**
 * The wait before retry `attempt` (1-based): the schedule above, each wait
 * stretched or shortened at random by up to a quarter. When the provider
 * asked for `requestedMs`, at least that, up to a minute, and only stretched,
 * so the retry doesn't come back early but still apart from the other runs
 * the provider told the same.
 */
export function retryDelay(
  attempt: number,
  requestedMs = 0,
  random: () => number = Math.random
) {
  const paced = nominalDelay(attempt) * (1 - JITTER + 2 * JITTER * random());
  const asked = Math.min(requestedMs, MAX_DELAY_MS) * (1 + JITTER * random());
  return Math.round(Math.max(paced, asked));
}

/**
 * Pi's text when a provider's `retry-after` was longer than its HTTP-level
 * retries wait: "Server requested 45s retry delay (max: 20s). 429 …".
 */
const SERVER_DELAY = /Server requested (\d+)s retry delay/;

/** The wait the provider asked for in a failed request's `message`, if any. */
export function requestedDelay(message: string) {
  const match = SERVER_DELAY.exec(message);
  return match ? Number(match[1]) * 1_000 : undefined;
}

/**
 * Whether the provider asked to wait longer than every retry would. That is a
 * quota or usage limit, not a throttle, even when Pi's message no longer says
 * so: rewording the error, Pi keeps the SDK's message but not the error's
 * type, OpenCode Go's `GoUsageLimitError` for one, which is what tells Pi's
 * classifier a usage limit from a throttle.
 */
export function outlastsRetries(message: string) {
  return (requestedDelay(message) ?? 0) > RETRY_BUDGET_MS;
}

/**
 * Pi settings whose next retry waits exactly `delayMs`. Pi computes the wait
 * itself, as `baseDelayMs × 2^(attempt − 1)` capped at `maxAgentDelayMs`, with
 * no jitter; with both set to the wanted wait the cap always applies.
 */
export function retrySettings(delayMs: number): typeof RETRY_SETTINGS {
  return { ...RETRY_SETTINGS, baseDelayMs: delayMs, maxAgentDelayMs: delayMs };
}

/**
 * Jitters a session's retries. Pi reads the retry settings each time it
 * schedules a retry, right after the failed request's `message_end`, so
 * `failed()` there sets the wait Pi is about to use. Pi counts retries in a
 * row and starts over after a request succeeds; `scheduled()` and `ended()`
 * follow its count. Should Pi ever rebuild its settings, the waits fall back
 * to {@link RETRY_SETTINGS}, unjittered. `delayFor` is the schedule, given
 * the wait the provider asked for, if any (tests shorten it).
 */
export function pacedRetries(
  settings: Pick<SettingsManager, "applyOverrides">,
  delayFor: (attempt: number, requestedMs?: number) => number = retryDelay
) {
  let streak = 0;
  return {
    /**
     * A request failed with `message`: should Pi retry it, this is the wait.
     * Asked to wait longer than every retry would, Pi gives up now instead.
     */
    failed(message = "") {
      if (outlastsRetries(message)) {
        settings.applyOverrides({ retry: { enabled: false } });
        return;
      }
      settings.applyOverrides({
        retry: retrySettings(delayFor(streak + 1, requestedDelay(message))),
      });
    },
    /** Pi scheduled retry `attempt`. */
    scheduled(attempt: number) {
      streak = attempt;
    },
    /** The retries ended, in a success or by giving up: the next failure starts over. */
    ended() {
      streak = 0;
    },
  };
}

/**
 * Rate-limit wording from the providers we use: Anthropic and gateways in
 * front of it (`rate_limit_error`, "RateLimit.Exceeded"), OpenAI-style
 * "too many requests", and a bare 429. A 429 inside a longer number (a token
 * count, a request id) doesn't count.
 */
const RATE_LIMIT = /rate.?limit|too many requests|(?<![a-z0-9])429(?![a-z0-9])/i;

/** Whether `message` is the provider refusing a request for going too fast. */
export function isRateLimit(message: string) {
  return RATE_LIMIT.test(message);
}

/**
 * The agent panel's line while Pi waits before another attempt. Naming the
 * rate limit matters: the wait can be a minute or more, and the user should
 * see the session holding on rather than stuck.
 */
export function retryStep(event: {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  errorMessage: string;
}) {
  const wait = `${formatDelay(event.delayMs)} (${event.attempt}/${event.maxAttempts})`;
  return isRateLimit(event.errorMessage) ? `Rate limited; retrying in ${wait}` : `Retrying in ${wait}`;
}

/** A retry delay as the agent panel says it: "4s", "1m", "1m 30s". */
export function formatDelay(ms: number) {
  const seconds = Math.max(1, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
}
