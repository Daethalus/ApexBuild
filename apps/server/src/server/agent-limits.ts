// The plan limits behind a user's agents, for the manager's `list_agents`:
// which model provider an agent's runs bill, how much of that plan the
// user has used, and whether a window is used up. A manager that can see this delegates to an agent that
// still has room instead of learning about an exhausted plan from a failed
// subagent.
//
// The usage itself comes from `model-usage-store.ts`, which reads it with
// the credential the user's runs use and keeps the answer for a few minutes (the
// sidebar polls the same store). Asking a provider can be slow, so the tool
// waits for it only briefly and then reports the agents without limits: the
// read lands in the store's cache for the next call.
import type { AgentDefinition, RuntimeInfo } from "@apex/protocol/agents";
import type { AssignedRuntime } from "@apex/protocol/runner";
import type {
  ModelUsageList,
  ProviderUsage,
  UsageProviderId,
  UsageWindow,
} from "@apex/protocol/model-usage";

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
   * No runtime in its chain has a plan with room: runs are refused until a
   * window resets. False when a window is used up but a fallback takes over.
   */
  limited: boolean;
  /** The plan's windows that apply to this agent's model, in the provider's order. */
  windows: AgentLimitWindow[];
  /** What is used up, why there are no windows, or a note about them. */
  note: string | null;
};

/** The longest `list_agents` waits for the usage before reporting agents without limits. */
export const USAGE_WAIT_MS = 6_000;

/** Claude's per-model windows carry the model in their id: `model_scoped:Opus`, `seven_day_opus`. */
const SCOPED_ID = [/^model_scoped:(.+)$/, /^seven_day_(.+)$/];

/** The model a window is scoped to, lowercased, or `null` for a plan-wide window. */
function scopedModel(window: UsageWindow): string | null {
  const scope = SCOPED_ID.map((pattern) => pattern.exec(window.id)?.[1]).find(Boolean) ?? "";
  return scope.trim().split(/\s+/)[0]?.toLowerCase() || null;
}

/**
 * Whether `window` limits runs of `model`: the plan-wide windows do, and a
 * per-model window only for the model it names ("Weekly · Opus" for an Opus
 * model, not for a Sonnet one).
 */
export function limitAppliesTo(model: { id: string; name: string }, window: UsageWindow): boolean {
  const scope = scopedModel(window);
  if (!scope) return true;
  return model.id.toLowerCase().includes(scope) || model.name.toLowerCase().includes(scope);
}

/** Why a window's use stops runs, for the manager. */
function usedNote(name: string, window: UsageWindow): string {
  const until = window.resetsAt ? ` until ${window.resetsAt}` : "";
  return `${name}'s ${window.label} limit is used up${until}, so runs that need ${name} are refused until it resets.`;
}

/** Where an agent's runs go when its first plan is used up and a later one still has room. */
function fallbackNote(first: AgentLimits, next: { runtime: AssignedRuntime; plan: AgentLimits }): string {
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
  const providers = new Map((usage?.providers ?? []).map((provider) => [provider.provider, provider]));
  const limits = new Map<string, AgentLimits>();
  for (const agent of agents) {
    const plans = resolveChain(agent.runtimes, catalog).runtimes.flatMap((runtime) => {
      const model = catalog.find((entry) => entry.id === runtime.id)?.models.find((m) => m.id === runtime.model.id);
      if (!model?.provider) return [];
      const plan = limitsForModel(model, providers.get(model.provider as UsageProviderId) ?? null);
      return plan ? [{ runtime, plan }] : [];
    });
    const [first] = plans;
    if (!first) continue;
    if (!first.plan.limited) {
      limits.set(agent.id, first.plan);
      continue;
    }
    // The runner moves on to the next runtime when one fails before writing
    // anything, which a refused request does: an agent with a fallback on a
    // plan that still has room can run, and its note says where it goes.
    const next = plans.slice(1).find(({ plan }) => hasRoom(plan));
    limits.set(agent.id, next ? { ...first.plan, limited: false, note: fallbackNote(first.plan, next) } : first.plan);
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
  const catalog = options.catalog ?? (await getRuntimes());
  const waitMs = options.waitMs ?? USAGE_WAIT_MS;
  // A slow provider doesn't take the others' limits with it.
  const usage = await (options.usage
    ? within(options.usage(userId).catch(() => null), waitMs)
    : userModelUsage(userId, { waitMs }).catch(() => null));
  return agentLimitsFrom(agents, catalog, usage);
}
