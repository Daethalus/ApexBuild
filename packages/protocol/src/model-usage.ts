// How much of their plan's limits a user's model providers have used, as
// the sidebar shows it: those of the credentials a run could use. They are the
// user's model secrets (Settings → Model secrets) or, in `local` mode without
// one, the computer's own sign-in. Nothing here carries a secret's value.
import type { ModelSecretName } from "./model-secrets.ts";

/** The providers usage is read for, by `ModelProviderDefinition.id`, in sidebar order. */
export const USAGE_PROVIDERS = ["anthropic", "opencode-go", "openai", "vercel-token-pass"] as const;

export type UsageProviderId = (typeof USAGE_PROVIDERS)[number];

/** The ones an agent SDK can be signed in to on the computer. The others only ever have a model secret. */
export type ComputerUsageProviderId = Exclude<UsageProviderId, "vercel-token-pass">;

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

/** The usage of one credential of a provider. */
export type ProviderUsage = {
  provider: UsageProviderId;
  /** "Claude", "OpenCode Go", "Codex", "Vercel Token Pass". */
  name: string;
  state: ProviderUsageState;
  /** Whose limits these are; for `not-configured`, where the credential would be. */
  source: UsageSource;
  /** The model secret it was read with. Absent for the computer's own sign-in, and when there is none. */
  secret?: { id: string; name: ModelSecretName; label: string };
  /** What the credential bills: "Claude subscription", "API key", "Go subscription". */
  plan: string | null;
  /** In the provider's order. Empty unless `state` is `ok`. */
  windows: UsageWindow[];
  /** A sentence for the user: why there are no windows, or a note about them. */
  message: string | null;
  /** When the backend last asked the provider (ISO 8601). */
  checkedAt: string;
};

/**
 * Response of `GET /api/account/model-usage`, in the order of
 * `USAGE_PROVIDERS`: one entry per model secret of a provider, or one saying
 * so when it has none. With `?partial=1` a provider is left out while any of
 * its secrets is still being read.
 */
export type ModelUsageList = { providers: ProviderUsage[] };
