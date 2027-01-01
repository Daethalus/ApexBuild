// Catalog of agent runtimes: the agent implementations workers can host and
// the models each one offers. Agents choose from it, so every runtime id here
// must also be known to the worker (`worker/src/runtimes.ts`).
//
// The runtime metadata below is built in, but model lists are reported by
// runners at startup and every minute (`runtime_models`): the models an SDK or
// account can reach belong to the sandbox's environment, not to the backend.
// Runners only run for a run or a model check (`discoveries.ts`), which is
// what fills the catalog before the first run. Until a runner reports a
// runtime, its built-in model list is used.
//
// The models at a user's own OpenAI-compatible endpoints aren't in those lists,
// which everyone sees. They are kept with the user's model secret and added to
// the runtimes that can call the endpoint, for that user only (`getRuntimes`).
//
// Agents are checked against the current catalog when saved. Entries removed
// from it later make agents' saved choices stale: `resolveChain` skips those,
// so the agent's other models are used, and reports them as issues.
import { desc, lt, sql } from "drizzle-orm";

import {
  AGENT_LIMITS,
  type AgentIssue,
  byPriority,
  type PrioritizedChoice,
  type RuntimeChoice,
  type RuntimeInfo,
  type RuntimeModel,
  type RuntimeThinking,
} from "@apex/protocol/agents";
import {
  endpointModelId,
  endpointThinking,
  modelApi,
  parseEndpointModelId,
} from "@apex/protocol/model-endpoints";
import type { AssignedRuntime, RuntimeModelsReport } from "@apex/protocol/runner";
import type { RuntimeAvailability } from "@apex/protocol/workers";

import { db, type Tx } from "./db/index.ts";
import { runtimeModels } from "./db/schema.ts";
import { userEndpointCatalogs } from "./model-secrets-store.ts";

/**
 * A Codex model with its reasoning (effort) levels. Codex's catalog also has
 * `ultra` (automatic task delegation) and `persistent` (a 24-hour budget),
 * which don't fit a run's time limit, so the app doesn't offer them.
 */
const codexModel = (id: string, name: string, levels: string[]): RuntimeModel => ({
  id,
  name,
  provider: "openai",
  thinking: { kind: "effort", levels, defaultLevel: "medium" },
});

/** The built-in catalog, and the fallback until a worker reports its models. */
const builtInRuntimes: RuntimeInfo[] = [
  {
    id: "claude-agent-sdk",
    name: "Claude Agent SDK",
    description: "Anthropic's agent harness, the engine behind Claude Code.",
    models: [
      { id: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "anthropic" },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
      { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", provider: "anthropic" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "anthropic" },
    ],
  },
  {
    id: "codex-sdk",
    name: "Codex SDK",
    description: "OpenAI's Codex agent harness, the engine behind Codex CLI.",
    models: [
      codexModel("gpt-6.3-astra", "GPT-6.3-Astra", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-6.2-sol", "GPT-6.2-Sol", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-6.2-astra", "GPT-6.2-Astra", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-6-astra", "GPT-6-Astra", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-6.1-sol", "GPT-6.1-Sol", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-6.1-terra", "GPT-6.1 Terra", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-6-sol", "GPT-6-Sol", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-6-luna", "GPT-6-Luna", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-5.6-sol", "GPT-5.6-Sol", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-5.6-terra", "GPT-5.6-Terra", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-5.6-luna", "GPT-5.6-Luna", ["low", "medium", "high", "xhigh", "max"]),
      codexModel("gpt-5.5", "GPT-5.5", ["low", "medium", "high", "xhigh"]),
    ],
  },
  {
    id: "pi-coding-agent",
    name: "Pi",
    description: "Pi, an open coding agent harness with a TypeScript SDK.",
    models: [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "anthropic" },
    ],
  },
];

// Integration tests set this to run against a deterministic worker runtime.
if (process.env.APEX_ENABLE_SCRIPTED_RUNTIME === "1") {
  builtInRuntimes.push({
    id: "scripted",
    name: "Scripted (test)",
    description: "Deterministic runtime for integration tests.",
    models: [{ id: "scripted", name: "Scripted" }],
  });
}

const runtimeIds = new Set(builtInRuntimes.map((runtime) => runtime.id));

/** The models Codex runs on OpenAI when it has OpenAI credentials (`agent-codex/src/catalog.ts`). */
const codexOpenAiIds = new Set(
  builtInRuntimes.find((runtime) => runtime.id === "codex-sdk")?.models.map((model) => model.id)
);

/**
 * The provider serving a model a runner reported without one: runners older
 * than `RuntimeModel.provider` (workers are upgraded on their own schedule).
 * Each runtime's rule for the providers model secrets configure: Claude Code
 * only has Anthropic; Codex runs its own catalog on OpenAI and the rest on
 * OpenCode Go; Pi (which ignores OpenCode Zen for a key from the environment)
 * has Claude on Anthropic, GPT on OpenAI and the rest on OpenCode Go.
 */
export function reportedProvider(runtimeId: string, model: RuntimeModel): string | undefined {
  if (model.provider) return model.provider;
  const endpoint = parseEndpointModelId(model.id);
  if (endpoint) return endpoint.provider;
  const id = model.id.toLowerCase();
  switch (runtimeId) {
    case "claude-agent-sdk":
      return "anthropic";
    case "codex-sdk":
      return codexOpenAiIds.has(model.id) ? "openai" : "opencode-go";
    case "pi-coding-agent":
      if (/claude/.test(id)) return "anthropic";
      if (/^(gpt|o\d|codex)/.test(id)) return "openai";
      return "opencode-go";
    default:
      return undefined;
  }
}

const withProvider = (runtimeId: string, model: RuntimeModel): RuntimeModel => {
  const provider = reportedProvider(runtimeId, model);
  return provider === model.provider ? model : { ...model, provider };
};

/** Reports older than this are no longer treated as evidence a worker is available. */
const FRESH_REPORT_MS = 3 * 60_000;
/** Old reports are pruned; until then, the newest one is a fallback when no worker is active. */
const REPORT_RETENTION_MS = 24 * 60 * 60_000;

const isLevel = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 32;

const isRuntimeThinking = (value: unknown): value is RuntimeThinking => {
  if (typeof value !== "object" || value === null) return false;
  const thinking = value as RuntimeThinking;
  return (
    (thinking.kind === "effort" || thinking.kind === "thinking") &&
    Array.isArray(thinking.levels) &&
    thinking.levels.length > 0 &&
    thinking.levels.length <= 16 &&
    thinking.levels.every(isLevel) &&
    (thinking.defaultLevel === undefined || isLevel(thinking.defaultLevel))
  );
};

const isRuntimeModel = (value: unknown): value is RuntimeModel =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as RuntimeModel).id === "string" &&
  typeof (value as RuntimeModel).name === "string" &&
  ((value as RuntimeModel).provider === undefined || typeof (value as RuntimeModel).provider === "string") &&
  ((value as RuntimeModel).thinking === undefined || isRuntimeThinking((value as RuntimeModel).thinking));

/**
 * The current catalog for `userId`: the built-in runtime metadata, with the
 * models workers report and those at the user's own endpoints. Without a user
 * only what everyone has. Fresh reports from all workers are combined, so a model is offered
 * when any active worker can run it. A runtime without a fresh report keeps
 * its last reported models, or the built-in list if it was never reported.
 */
export async function getRuntimes(userId: string | null, tx?: Tx): Promise<RuntimeInfo[]> {
  const catalog = await loadCatalog(tx);
  const endpoints = userId ? await userEndpointCatalogs(userId, tx) : [];
  return catalog.map(({ id, name, description, models }) => {
    const own = endpoints.flatMap(({ provider, api, models }) =>
      models
        .filter((model) => modelApi(id, api, model))
        .map((model): RuntimeModel => {
          const thinking = endpointThinking(id, model.efforts);
          return { id: endpointModelId(provider, model.id), name: model.name, provider, ...(thinking && { thinking }) };
        })
    );
    // Two keys for one endpoint list the same models.
    return { id, name, description, models: [...models, ...new Map(own.map((model) => [model.id, model])).values()] };
  });
}

/** The catalog of `getRuntimes`, saying where each runtime's model list comes from. */
export async function getRuntimeAvailability(): Promise<RuntimeAvailability[]> {
  return (await loadCatalog()).map(({ reportedAt, ...entry }) => ({
    ...entry,
    ...(reportedAt && { reportedAt: reportedAt.toISOString() }),
  }));
}

type CatalogEntry = RuntimeInfo & { source: RuntimeAvailability["source"]; reportedAt: Date | null };

/** Pass `tx` inside a transaction, so the read doesn't take a second pooled connection. */
async function loadCatalog(tx?: Tx): Promise<CatalogEntry[]> {
  const rows = await (tx ?? db())
    .select({
      runtimeId: runtimeModels.runtimeId,
      models: runtimeModels.models,
      reportedAt: runtimeModels.reportedAt,
    })
    .from(runtimeModels)
    .orderBy(desc(runtimeModels.reportedAt));
  const freshThreshold = Date.now() - FRESH_REPORT_MS;
  /** Last report per runtime, newest first (the first one seen wins). */
  const last = new Map<string, { models: RuntimeModel[]; reportedAt: Date }>();
  /** Models reported for a runtime by at least one fresh report. */
  const fresh = new Map<string, Map<string, RuntimeModel>>();
  for (const row of rows) {
    if (!runtimeIds.has(row.runtimeId)) continue;
    const models = row.models.filter(isRuntimeModel).map((model) => withProvider(row.runtimeId, model));
    if (!last.has(row.runtimeId)) last.set(row.runtimeId, { models, reportedAt: row.reportedAt });
    if (row.reportedAt.getTime() < freshThreshold) continue;
    const merged = fresh.get(row.runtimeId) ?? new Map<string, RuntimeModel>();
    for (const model of models) if (!merged.has(model.id)) merged.set(model.id, model);
    fresh.set(row.runtimeId, merged);
  }
  return builtInRuntimes.map((runtime): CatalogEntry => {
    const reported = fresh.get(runtime.id);
    const lastReport = last.get(runtime.id);
    if (!lastReport) return { ...runtime, source: "built-in", reportedAt: null };
    // A fresh report exists only if the newest one is fresh.
    return reported
      ? { ...runtime, models: [...reported.values()], source: "workers", reportedAt: lastReport.reportedAt }
      : { ...runtime, models: lastReport.models, source: "last-report", reportedAt: lastReport.reportedAt };
  });
}

/**
 * Whether a model check should refresh the catalog: a runtime was never
 * reported, or its newest report is older than `maxAgeMs` or than `since`
 * (e.g. a worker that started since, whose sandboxes may differ).
 */
export async function catalogNeedsDiscovery(
  tx: Tx,
  maxAgeMs: number,
  since: Date | null = null
): Promise<boolean> {
  const oldest = Math.max(Date.now() - maxAgeMs, since?.getTime() ?? 0);
  return (await loadCatalog(tx)).some(
    (entry) => !entry.reportedAt || entry.reportedAt.getTime() < oldest
  );
}

/**
 * Replace the stored model lists with a report from a run or a model check.
 * Returns how many of the catalog's runtimes it covered.
 */
export async function saveRuntimeModels(
  runId: string,
  report: RuntimeModelsReport
): Promise<number> {
  const entries = report.runtimes.filter((entry) => runtimeIds.has(entry.id));
  if (!entries.length) return 0;
  await db().transaction(async (tx) => {
    // Keep the table bounded; finished runs' reports expire.
    await tx
      .delete(runtimeModels)
      .where(lt(runtimeModels.reportedAt, new Date(Date.now() - REPORT_RETENTION_MS)));
    for (const { id, models } of entries) {
      await tx
        .insert(runtimeModels)
        .values({ runId, runtimeId: id, models })
        .onConflictDoUpdate({
          target: [runtimeModels.runId, runtimeModels.runtimeId],
          set: { models, reportedAt: sql`now()` },
        });
    }
  });
  return entries.length;
}

export const findRuntime = (id: string, catalog: RuntimeInfo[]) =>
  catalog.find((runtime) => runtime.id === id);

/**
 * The models a run of the agent can use, by priority: its chain minus entries
 * the catalog no longer has. Which of several with the same priority goes first
 * is decided when a run is queued (`model-turns.ts`). `issues` explains each
 * skipped entry, plus an error when nothing is left.
 */
export function resolveChain(
  chain: RuntimeChoice[],
  catalog: RuntimeInfo[]
): {
  runtimes: AssignedRuntime[];
  issues: AgentIssue[];
} {
  const resolved: AssignedRuntime[] = [];
  const issues: AgentIssue[] = [];
  for (const choice of byPriority(chain)) {
    const position = `priority ${choice.priority}`;
    const runtime = findRuntime(choice.runtime, catalog);
    if (!runtime) {
      issues.push({
        level: "warning",
        message: `Runtime "${choice.runtime}" (${position}) is no longer available, so it is skipped.`,
      });
      continue;
    }
    const model = runtime.models.find((m) => m.id === choice.model);
    if (!model) {
      issues.push({
        level: "warning",
        message: `${runtime.name} no longer offers model "${choice.model}" (${position}), so it is skipped.`,
      });
      continue;
    }
    // A level the model dropped isn't worth skipping the entry for: it runs
    // at the runtime's default instead.
    const thinking = choice.thinking;
    const keepsLevel = thinking === undefined || model.thinking?.levels.includes(thinking);
    if (!keepsLevel) {
      issues.push({
        level: "warning",
        message: `${model.name} on ${runtime.name} no longer offers the "${thinking}" ${levelNoun(model)} (${position}), so it runs at the default.`,
      });
    }
    resolved.push({
      id: runtime.id,
      name: runtime.name,
      model: { id: model.id, name: model.name },
      ...(keepsLevel && thinking !== undefined && { thinking }),
      priority: choice.priority,
    });
  }
  if (!resolved.length) {
    issues.push({
      level: "error",
      message: "None of the agent's runtimes is available, so it can't run. Choose a runtime and model.",
    });
  }
  return { runtimes: resolved, issues };
}

/** Where an entry is in the list a client sent, for messages. */
const entryAt = (index: number) => `entry ${index + 1}`;

/**
 * Checks a chain sent by a client against the catalog; strict, unlike
 * `resolveChain`. Returns the chain by priority, or an error message.
 */
export function parseChain(
  value: unknown,
  maxLength: number,
  catalog: RuntimeInfo[]
): PrioritizedChoice[] | string {
  if (!Array.isArray(value) || value.length === 0) {
    return "`runtimes` must list at least one runtime.";
  }
  if (value.length > maxLength) {
    return `An agent can have at most ${maxLength} models.`;
  }
  const chain: RuntimeChoice[] = [];
  for (const [i, entry] of value.entries()) {
    const { runtime: id, model: modelId, thinking, priority } = (entry ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || typeof modelId !== "string") {
      return `Choose a runtime and a model (${entryAt(i)}).`;
    }
    const runtime = findRuntime(id, catalog);
    if (!runtime) return `Unknown runtime "${id}" (${entryAt(i)}).`;
    const model = runtime.models.find((m) => m.id === modelId);
    if (!model) {
      return `${runtime.name} doesn't offer model "${modelId}" (${entryAt(i)}).`;
    }
    // `null` or absent: the runtime's default level.
    if (thinking !== undefined && thinking !== null) {
      if (typeof thinking !== "string") return `\`thinking\` must be a string (${entryAt(i)}).`;
      if (!model.thinking?.levels.includes(thinking)) {
        return model.thinking
          ? `${model.name} on ${runtime.name} has no "${thinking}" ${levelNoun(model)} (${entryAt(i)}). Choose one of: ${model.thinking.levels.join(", ")}.`
          : `${model.name} on ${runtime.name} has no thinking or effort levels to choose from (${entryAt(i)}).`;
      }
    }
    if (chain.some((c) => c.runtime === id && c.model === modelId)) {
      return `${model.name} on ${runtime.name} is in the list twice (${entryAt(i)}).`;
    }
    // `null` or absent: its place in the list (`byPriority`).
    if (priority !== undefined && priority !== null && !isPriority(priority)) {
      return `\`priority\` must be a whole number from 1, which goes first, to ${AGENT_LIMITS.priority} (${entryAt(i)}).`;
    }
    chain.push({
      runtime: id,
      model: modelId,
      ...(typeof thinking === "string" && { thinking }),
      ...(isPriority(priority) && { priority }),
    });
  }
  return byPriority(chain);
}

const isPriority = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= AGENT_LIMITS.priority;

/** "effort level" or "thinking level", as the model's runtime calls it. */
const levelNoun = (model: RuntimeModel) =>
  model.thinking?.kind === "effort" ? "effort level" : "thinking level";
