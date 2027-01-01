// Which of a user's model secrets a run signs in with, when they have several
// for a provider. It is decided when the run's runner fetches it, for every
// runtime of the agent's chain: all of the user's secrets the runtime can use,
// best first. The runner tries the next one when a runtime fails before it
// replied, because the usage known here can be a few minutes old.
//
// A plan with room comes first, then one whose usage couldn't be read, then
// keys that bill per token, which cost extra, and used-up plans last, the one
// that resets soonest first. Among equals the user's strategy decides:
// `in-order` takes the first in their list, `round-robin` the least used one.
//
// Usage is read before the transaction that chooses (nothing may wait for the
// network inside one), and choices are made one at a time: a run counts the
// ones chosen just before it, so ten runs started at once are shared out too.
import { and, count, eq, inArray, isNotNull, ne } from "drizzle-orm";

import {
  type AssignedEndpoint,
  modelApi,
  type ModelEndpointApi,
  parseEndpointModelId,
} from "@apex/protocol/model-endpoints";
import {
  isModelSecretName,
  type ModelSecretChoice,
  type ModelSecretName,
  type ModelSecretStrategy,
  type ModelSecretValues,
  providerOfSecret,
  runtimeTakesSecret,
} from "@apex/protocol/model-secrets";
import { type ProviderUsage, USAGE_PROVIDERS, type UsageWindow } from "@apex/protocol/model-usage";
import type { AssignedRuntime } from "@apex/protocol/runner";

import { db, type Tx } from "./db/index.ts";
import { ACTIVE_RUN_STATUSES, accountModelSecrets, type RunRow, runs, runTranscripts, sessions } from "./db/schema.ts";
import {
  assignedEndpoints,
  loadModelSecretStrategy,
  loadUserModelSecrets,
  modelSecretValues,
  type UserModelSecret,
} from "./model-secrets-store.ts";
import { type SecretUsage, userSecretUsage } from "./model-usage-store.ts";
import { getRuntimes, reportedProvider } from "./runtimes.ts";

type Model = { id: string; name: string };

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
export function limitAppliesTo(model: Model, window: UsageWindow): boolean {
  const scope = scopedModel(window);
  if (!scope) return true;
  return model.id.toLowerCase().includes(scope) || model.name.toLowerCase().includes(scope);
}

/** What a run in progress counts for, in percent of a plan: its usage shows up only later. */
const ACTIVE_RUN_PERCENT = 5;
/**
 * How much more of a plan may be used before a session leaves the secret it
 * started with: another account has none of its prompt cached, and OpenAI
 * can't continue its transcript there.
 */
const SAME_SECRET_PERCENT = 15;

/** What a choice weighs, best first. */
const ROOM = 0;
const UNKNOWN = 1;
const PER_TOKEN = 2;
const USED_UP = 3;

export type SecretCandidate = {
  /** Null: not known. */
  usage: ProviderUsage | null;
  /** The user's runs in progress that started with it. */
  activeRuns?: number;
  /** When a run last started with it. */
  lastUsedAt?: Date | null;
  /** The session's last run used it. */
  continues?: boolean;
};

function weigh(usage: ProviderUsage | null, model: Model, now: number) {
  if (usage?.state === "no-limits") return { tier: PER_TOKEN, percent: 0, resetsAt: 0 };
  if (usage?.state !== "ok") return { tier: UNKNOWN, percent: 0, resetsAt: 0 };
  // A window that has reset since it was read starts over.
  const windows = usage.windows.filter(
    (window) => limitAppliesTo(model, window) && !(window.resetsAt && Date.parse(window.resetsAt) <= now)
  );
  const limited = windows.filter((window) => window.limited);
  return {
    tier: limited.length ? USED_UP : ROOM,
    // Paid usage past the plan is no part of the plan.
    percent: Math.max(0, ...windows.filter((window) => window.id !== "extra_usage").map((window) => window.percent)),
    // It has room again once every used-up window has reset.
    resetsAt: Math.max(0, ...limited.map((window) => (window.resetsAt ? Date.parse(window.resetsAt) : Infinity))),
  };
}

/** `candidates`, which are in the user's order, best first for a run of `model`. */
export function rankSecrets<T extends SecretCandidate>(
  candidates: readonly T[],
  model: Model,
  strategy: ModelSecretStrategy,
  now = Date.now()
): T[] {
  return candidates
    .map((candidate, index) => {
      const { tier, percent, resetsAt } = weigh(candidate.usage, model, now);
      const score =
        percent + (candidate.activeRuns ?? 0) * ACTIVE_RUN_PERCENT - (candidate.continues ? SAME_SECRET_PERCENT : 0);
      return { candidate, index, tier, resetsAt, score, lastUsedAt: candidate.lastUsedAt?.getTime() ?? 0 };
    })
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.tier === USED_UP && a.resetsAt !== b.resetsAt) return a.resetsAt - b.resetsAt;
      const fairer = strategy === "round-robin" ? a.score - b.score || a.lastUsedAt - b.lastUsedAt : 0;
      return fairer || a.index - b.index;
    })
    .map(({ candidate }) => candidate);
}

/** What an endpoint said about `model` when its models were last read. */
const modelAt = ({ models }: NonNullable<UserModelSecret["endpoint"]>, model: Model) =>
  models.find(({ id }) => id === parseEndpointModelId(model.id)?.model);

/** The API `runtime` calls `model` with at an endpoint. Undefined when it can't. */
const apiOf = (endpoint: NonNullable<UserModelSecret["endpoint"]>, { id, model }: AssignedRuntime): ModelEndpointApi | undefined =>
  modelApi(id, endpoint.api, modelAt(endpoint, model));

/** The secrets `runtime` can use for its model, which is one of `provider`'s. */
const usableSecrets = <T extends { name: ModelSecretName; endpoint?: UserModelSecret["endpoint"] }>(
  secrets: readonly T[],
  runtime: AssignedRuntime,
  provider: string | undefined
) =>
  secrets.filter(({ name, endpoint }) =>
    endpoint
      ? endpoint.provider === provider && apiOf(endpoint, runtime)
      : providerOfSecret(name) === provider && runtimeTakesSecret(runtime.id, name)
  );

/** A secret as the runner gets it for a run on `runtime`, which can use it. */
function choiceOf({ id, name, label, value, endpoint }: UserModelSecret, runtime: AssignedRuntime): ModelSecretChoice {
  if (!endpoint) return { id, name, label, value };
  const { baseUrl } = endpoint;
  const api = apiOf(endpoint, runtime) ?? endpoint.api;
  const { contextWindow, maxOutputTokens, efforts } = modelAt(endpoint, runtime.model) ?? {};
  return {
    id,
    name,
    label,
    value,
    endpoint: {
      baseUrl,
      api,
      ...(contextWindow && { contextWindow }),
      ...(maxOutputTokens && { maxOutputTokens }),
      ...(efforts && { efforts }),
    },
  };
}

/** The provider of each runtime's model. */
async function providersOf(runtimes: readonly AssignedRuntime[], tx?: Tx): Promise<(string | undefined)[]> {
  // Whose endpoints there are doesn't matter: their models say where they are.
  const catalog = await getRuntimes(null, tx);
  return runtimes.map(({ id, model }) =>
    reportedProvider(id, catalog.find((entry) => entry.id === id)?.models.find((entry) => entry.id === model.id) ?? model)
  );
}

/** The longest a run waits for its secrets' usage; the last known one is used instead. */
const USAGE_WAIT_MS = 3_000;

/**
 * What `chooseRunSecrets` needs to know about the plans behind `run`, read
 * outside a transaction. Nothing is read, and no time spent, unless there is
 * a choice to make.
 */
export async function usageForRun(run: Pick<RunRow, "sessionId" | "assignment">): Promise<SecretUsage> {
  const [session] = await db().select({ userId: sessions.userId }).from(sessions).where(eq(sessions.id, run.sessionId));
  const userId = session?.userId;
  if (!userId) return new Map();
  const secrets = (
    await db()
      .select({ name: accountModelSecrets.name })
      .from(accountModelSecrets)
      .where(eq(accountModelSecrets.userId, userId))
  ).flatMap(({ name }) => (isModelSecretName(name) ? [{ name }] : []));
  if (secrets.length < 2) return new Map();
  const { runtimes } = run.assignment.agent;
  const providers = await providersOf(runtimes);
  const undecided = USAGE_PROVIDERS.filter((id) =>
    runtimes.some((runtime, i) => providers[i] === id && usableSecrets(secrets, runtime, id).length > 1)
  );
  if (!undecided.length) return new Map();
  return userSecretUsage(userId, undecided, USAGE_WAIT_MS);
}

export type RunSecrets = {
  /** `RunAssignment.modelSecrets`: of every provider, for the runner's model report. */
  modelSecrets: ModelSecretValues;
  /** `RunAssignment.secretChoices`. */
  secretChoices: ModelSecretChoice[][];
  /** `RunAssignment.modelEndpoints`. */
  modelEndpoints: AssignedEndpoint[];
  /** `AssignedResume.secretId`. */
  resumeSecretId: string | null;
};

/** Choose the secrets of `run`, whose session is `userId`'s, and record the one it starts with. */
export async function chooseRunSecrets(
  tx: Tx,
  run: Pick<RunRow, "id" | "assignment">,
  userId: string | null,
  usage: SecretUsage
): Promise<RunSecrets> {
  const { agent, resume } = run.assignment;
  const [transcript] = resume
    ? await tx
        .select({ secretId: runTranscripts.modelSecretId })
        .from(runTranscripts)
        .where(eq(runTranscripts.runId, resume.runId))
    : [];
  const resumeSecretId = transcript?.secretId ?? null;

  const secrets = await loadUserModelSecrets(tx, userId);
  const strategy = userId ? await loadModelSecretStrategy(tx, userId) : "round-robin";
  const active = new Map(
    userId && secrets.length > 1
      ? (
          await tx
            .select({ id: runs.modelSecretId, runs: count() })
            .from(runs)
            .innerJoin(sessions, eq(sessions.id, runs.sessionId))
            .where(
              and(
                eq(sessions.userId, userId),
                inArray(runs.status, ACTIVE_RUN_STATUSES),
                isNotNull(runs.modelSecretId),
                ne(runs.id, run.id)
              )
            )
            .groupBy(runs.modelSecretId)
        ).map((row) => [row.id, row.runs])
      : []
  );
  const candidates = secrets.map((secret) => ({
    ...secret,
    usage: usage.get(secret.id) ?? null,
    activeRuns: active.get(secret.id) ?? 0,
    continues: secret.id === resumeSecretId,
  }));
  const providers = secrets.length ? await providersOf(agent.runtimes, tx) : [];
  const secretChoices = agent.runtimes.map((runtime, i) =>
    rankSecrets(usableSecrets(candidates, runtime, providers[i]), runtime.model, strategy).map((secret) =>
      choiceOf(secret, runtime)
    )
  );

  const chosen = secretChoices[0]?.[0]?.id ?? null;
  await tx.update(runs).set({ modelSecretId: chosen }).where(eq(runs.id, run.id));
  if (chosen) {
    await tx.update(accountModelSecrets).set({ lastUsedAt: new Date() }).where(eq(accountModelSecrets.id, chosen));
  }
  return {
    modelSecrets: modelSecretValues([...secretChoices.flat(), ...secrets]),
    secretChoices,
    modelEndpoints: assignedEndpoints(secrets),
    resumeSecretId,
  };
}
