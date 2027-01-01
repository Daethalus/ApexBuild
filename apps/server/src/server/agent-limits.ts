// The plan limits behind a user's agents, for the manager's `list_agents`:
// which model provider an agent's runs bill, how much of that plan the
// user has used, and whether a window is used up. A manager that can see this delegates to an agent that
// still has room instead of learning about an exhausted plan from a failed
// subagent.
//
// With several model secrets for a provider, an agent is limited only when
// all of those its runtime can use are, and the limits are those of the one with
// the most room.
//
// The usage itself comes from `model-usage-store.ts`, which reads it with
// the credentials the user's runs use and keeps the answer for a few minutes (the
// sidebar polls the same store). Asking a provider can be slow, so the tool
// waits for it only briefly and then reports the agents without limits: the
// read lands in the store's cache for the next call.
import type { AgentDefinition, RuntimeInfo } from "@apex/protocol/agents";
import { runtimeTakesSecret } from "@apex/protocol/model-secrets";
import type { AssignedRuntime } from "@apex/protocol/runner";
import type { ModelUsageList, ProviderUsage, UsageWindow } from "@apex/protocol/model-usage";

import { limitAppliesTo, rankSecrets } from "./model-secret-choice.ts";
import { userModelUsage } from "./model-usage-store.ts";
import { getRuntimes, resolveChain } from "./runtimes.ts";

/** A plan window as `list_agents` reports it. */
export type AgentLimitWindow = {
  /** "5-hour", "Weekly", "Weekly · Opus", "Monthly". */
  label: string;
  /** Share of the window's allowance used, 0–100. */
  percent: number;
  /** When the window resets (ISO 8601), if the provider says. */
  resetsAt: string | null;
};

/** The plan limits one agent's runs consume. */
export type AgentLimits = {
  /** The provider serving its model: "anthropic", "openai", "opencode-go". */
  provider: string;
  /** What the provider's usage reader calls it: "Claude", "Codex", "OpenCode Go". */
  name: string;
  /** What its credential bills: "Claude subscription", "API key", "ChatGPT plan", … */
  plan: string | null;
  /**
   * `ok`: `windows` holds the plan's usage. `no-limits`: the credential bills
   * per token. `not-configured` or `error`: nothing is known about the plan.
   */
  state: ProviderUsage["state"];
  /**
   * None of its models has a plan with room: runs are refused until a window
   * resets. False when a window is used up but another of its models takes over.
   */
  limited: boolean;
  /** The plan's windows that apply to this agent's model, in the provider's order. */
  windows: AgentLimitWindow[];
  /** What is used up, why there are no windows, or a note about them. */
  note: string | null;
};

/** The longest `list_agents` waits for the usage before reporting agents without limits. */
export const USAGE_WAIT_MS = 6_000;

/** Why a window's use stops runs, for the manager. */
function usedNote(name: string, window: UsageWindow): string {
  const until = window.resetsAt ? ` until ${window.resetsAt}` : "";
  return `${name}'s ${window.label} limit is used up${until}, so runs that need ${name} are refused until it resets.`;
}

/** Where an agent's runs go when its first plan is used up and another one still has room. */
function nextNote(first: AgentLimits, next: { runtime: AssignedRuntime; plan: AgentLimits }): string {
  return `${first.note} Its runs then move on to ${next.runtime.model.name} on ${next.plan.name}, which has room.`;
}

/**
 * One model's provider usage as `list_agents` reports it, or `null` when the
 * user's usage doesn't cover the provider (a runtime with no provider,
 * such as the scripted test one).
 */
export function limitsForModel(model: { id: string; name: string }, usage: ProviderUsage | null): AgentLimits | null {
  if (!usage) return null;
  const windows = usage.state === "ok" ? usage.windows.filter((window) => limitAppliesTo(model, window)) : [];
  const used = windows.find((window) => window.limited) ?? null;
  return {
    provider: usage.provider,
    name: usage.name,
    plan: usage.plan,
    state: usage.state,
    limited: used !== null,
    windows: windows.map(({ label, percent, resetsAt }) => ({ label, percent, resetsAt })),
    note: used ? usedNote(usage.name, used) : usage.message,
  };
}

/** Whether a plan is known to leave runs alone: read with room, or billed per token. */
const hasRoom = (plan: AgentLimits) => !plan.limited && (plan.state === "ok" || plan.state === "no-limits");

/**
 * The limits `runtime` has for `model`: of the user's secrets it can use for
 * the model's provider, those of the one with the most room.
 */
function bestLimits(runtime: string, model: { id: string; name: string; provider?: string }, usage: ModelUsageList | null) {
  const usages = (usage?.providers ?? []).filter(
    ({ provider, secret }) => provider === model.provider && (!secret || runtimeTakesSecret(runtime, secret.name))
  );
  const ranked = rankSecrets(usages.map((one) => ({ usage: one })), model, "round-robin");
  const best = limitsForModel(model, ranked[0]?.usage ?? null);
  if (!best || usages.length < 2) return best;
  const which = `"${ranked[0].usage.secret?.label}"`;
  const all = `the user's ${usages.length} ${best.name} model secrets`;
  const several = best.limited
    ? `All of ${all} are used up, and ${which} resets first.`
    : `These are the limits of ${which}, the one with the most room of ${all}.`;
  return { ...best, note: [several, best.note].filter(Boolean).join(" ") };
}

/**
 * The plan limits of each agent's runs, by agent id: the provider of its first
 * usable runtime, or of the first one after it whose plan still has room.
 * Agents whose model has no provider, or whose runtime chain has no usable
 * entry, are left out (they report no limits).
 */
export function agentLimitsFrom(
  agents: AgentDefinition[],
  catalog: RuntimeInfo[],
  usage: ModelUsageList | null
): Map<string, AgentLimits> {
  const limits = new Map<string, AgentLimits>();
  for (const agent of agents) {
    const plans = resolveChain(agent.runtimes, catalog).runtimes.flatMap((runtime) => {
      const model = catalog.find((entry) => entry.id === runtime.id)?.models.find((m) => m.id === runtime.model.id);
      if (!model?.provider) return [];
      const plan = bestLimits(runtime.id, model, usage);
      return plan ? [{ runtime, plan }] : [];
    });
    const [first] = plans;
    if (!first) continue;
    if (!first.plan.limited) {
      limits.set(agent.id, first.plan);
      continue;
    }
    // The runner moves on to the next runtime when one fails before writing
    // anything, which a refused request does: an agent with another model on a
    // plan that still has room can run, and its note says where it goes.
    const next = plans.slice(1).find(({ plan }) => hasRoom(plan));
    limits.set(agent.id, next ? { ...first.plan, limited: false, note: nextNote(first.plan, next) } : first.plan);
  }
  return limits;
}

/** `work`, or `null` when it takes longer than `ms`. The work itself keeps going. */
function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref();
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * The limits of `userId`'s worker agents, by agent id: their runs use that
 * user's model secrets, or the computer's sign-in in `local` mode, so it is that user's plan they consume. Never throws
 * and gives up waiting after `waitMs`: whatever can't be read in time is
 * simply not reported.
 */
export async function agentLimits(
  userId: string,
  agents: AgentDefinition[],
  options: {
    usage?: (userId: string) => Promise<ModelUsageList>;
    /** The runtime catalog, when the caller already has it (tests pass one). */
    catalog?: RuntimeInfo[];
    waitMs?: number;
  } = {}
): Promise<Map<string, AgentLimits>> {
  if (!agents.length) return new Map();
  const catalog = options.catalog ?? (await getRuntimes(userId));
  const waitMs = options.waitMs ?? USAGE_WAIT_MS;
  // A slow provider doesn't take the others' limits with it.
  const usage = await (options.usage
    ? within(options.usage(userId).catch(() => null), waitMs)
    : userModelUsage(userId, { waitMs }).catch(() => null));
  return agentLimitsFrom(agents, catalog, usage);
}
