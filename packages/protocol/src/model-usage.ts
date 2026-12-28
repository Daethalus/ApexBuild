// How much of their plan's limits a user's model providers have used, as
// the sidebar shows it: those of the credential a run would use. That is the
// user's model secret (Settings → Model secrets) or, in `local` mode without
// one, the computer's own sign-in. Nothing here carries a secret.

/** The providers usage is read for, by `ModelProviderDefinition.id`, in sidebar order. */
export const USAGE_PROVIDERS = ["anthropic", "opencode-go", "openai"] as const;

export type UsageProviderId = (typeof USAGE_PROVIDERS)[number];

/** Where a provider's credential comes from: the account's model secret, or this computer's own sign-in (`local` mode). */
export type UsageSource = "secret" | "computer";

/** One limit window of a plan, such as Claude's 5-hour window or OpenCode Go's month. */
export type UsageWindow = {
  /** The provider's name for it: "five_hour", "seven_day", "rolling", "monthly", … */
  id: string;
  /** For people: "5-hour", "Weekly", "Weekly · Opus", "Monthly". */
  label: string;
  /** Share of the window's allowance used, 0–100. */
  percent: number;
  /** When the window resets (ISO 8601), if the provider says. */
  resetsAt: string | null;
  /** The provider refuses requests until the window resets. */
  limited: boolean;
};

/**
 * - `ok`: `windows` holds the plan's usage.
 * - `no-limits`: the credential bills per token (an API key), so there is no plan to show.
 * - `not-configured`: there is no credential for the provider in `source`.
 * - `error`: the provider didn't answer, or refused the credential; `message` says which.
 */
export type ProviderUsageState = "ok" | "no-limits" | "not-configured" | "error";

export type ProviderUsage = {
  provider: UsageProviderId;
  /** "Claude", "OpenCode Go", "Codex". */
  name: string;
  state: ProviderUsageState;
  /** Whose limits these are; for `not-configured`, where the credential would be. */
  source: UsageSource;
  /** What the credential bills: "Claude subscription", "API key", "Go subscription". */
  plan: string | null;
  /** In the provider's order. Empty unless `state` is `ok`. */
  windows: UsageWindow[];
  /** A sentence for the user: why there are no windows, or a note about them. */
  message: string | null;
  /** When the backend last asked the provider (ISO 8601). */
  checkedAt: string;
};

/** Response of `GET /api/account/model-usage`, one entry per `USAGE_PROVIDERS`, or fewer with `?partial=1` while some are still being read. */
export type ModelUsageList = { providers: ProviderUsage[] };
