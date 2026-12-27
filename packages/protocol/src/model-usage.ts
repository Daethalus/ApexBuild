// How much of their plan's limits a user's model providers have used, as
// the sidebar shows it. The backend asks each provider with that user's
// model secrets (Settings → Model secrets); nothing here carries a secret.

/** The providers usage is read for, by `ModelProviderDefinition.id`, in sidebar order. */
export const USAGE_PROVIDERS = ["anthropic", "opencode-go", "openai"] as const;

export type UsageProviderId = (typeof USAGE_PROVIDERS)[number];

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
 * - `not-configured`: the account has no secret for the provider.
 * - `error`: the provider didn't answer, or refused the credential; `message` says which.
 */
export type ProviderUsageState = "ok" | "no-limits" | "not-configured" | "error";

export type ProviderUsage = {
  provider: UsageProviderId;
  /** "Claude", "OpenCode Go", "Codex". */
  name: string;
  state: ProviderUsageState;
  /** What the credential bills: "Claude subscription", "API key", "Go subscription". */
  plan: string | null;
  /** In the provider's order. Empty unless `state` is `ok`. */
  windows: UsageWindow[];
  /** A sentence for the user: why there are no windows, or a note about them. */
  message: string | null;
  /** When the backend last asked the provider (ISO 8601). */
  checkedAt: string;
};

/** Response of `GET /api/account/model-usage`, one entry per `USAGE_PROVIDERS`. */
export type ModelUsageList = { providers: ProviderUsage[] };
