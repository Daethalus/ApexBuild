// Backend side of the runner contract: authentication and validation of what
// runners send. The wire types live in `@apex/protocol/runner`, shared with
// the runner itself.
import type { RuntimeThinking } from "@apex/protocol/agents";
import {
  ENDPOINT_LIMITS,
  type EndpointModel,
  type EndpointReport,
  isModelEndpointApi,
  parseEfforts,
} from "@apex/protocol/model-endpoints";
import { isBranchName, type GitAccessRequest, type GitStateReport } from "@apex/protocol/git";
import type { AgentSession, ChatSource, ChatTool, RunStats } from "@apex/protocol/sessions";
import {
  MAX_SESSION_TITLE_CHARS,
  MAX_WORKSPACE_COPIES,
  MAX_WORKSPACE_DIRT,
  type RunWorkspaceDirt,
  type RunWorkspaceState,
  type RuntimeModelsReport,
  type RunnerEvent,
} from "@apex/protocol/runner";

/** The run token from `Authorization: Bearer <token>`, if present. */
export function readRunToken(request: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

const MAX_ID_LENGTH = 128;
/** Bounds for a runner's model report. Generous, but not unbounded. */
const MAX_REPORTED_RUNTIMES = 50;
const MAX_REPORTED_MODELS = 500;
/** A user can have `MAX_SECRETS_PER_PROVIDER` of them. */
const MAX_REPORTED_ENDPOINTS = 20;
const MAX_THINKING_LEVELS = 16;
const MAX_LEVEL_LENGTH = 32;

const TOOL_STATES = new Set<ChatTool["state"]>([
  "input-streaming",
  "input-available",
  "approval-requested",
  "approval-responded",
  "output-available",
  "output-error",
  "output-denied",
]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_ID_LENGTH;
const isOptionalString = (v: unknown) => v === undefined || typeof v === "string";
const isOptionalSize = (v: unknown): v is number | undefined => v === undefined || (Number.isSafeInteger(v) && (v as number) > 0);
const isOptionalDuration = (v: unknown) => v === undefined || (Number.isFinite(v) && (v as number) >= 0);
/** A file id: the `files` table's uuid. */
const isUuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** A repository name, as agents use it. */
const isRepositoryName = (v: unknown): v is string =>
  typeof v === "string" && /^[a-z0-9][a-z0-9._-]{0,62}$/.test(v);

const isSha = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{7,64}$/i.test(v);

/** Checks the body of `POST /api/runner/runs/:id/git/access`. */
export function parseGitAccessRequest(raw: unknown): GitAccessRequest | null {
  if (!isObject(raw) || !isRepositoryName(raw.repository)) return null;
  if (raw.access !== "read" && raw.access !== "write") return null;
  if (!Object.keys(raw).every((key) => key === "repository" || key === "access")) return null;
  return { repository: raw.repository, access: raw.access };
}

/** Maximum repositories one state report may carry. */
const MAX_GIT_STATE_REPOSITORIES = 100;

/** Checks the body of `POST /api/runner/runs/:id/git/state`. */
export function parseGitStateReport(raw: unknown): GitStateReport | null {
  if (!isObject(raw) || !Array.isArray(raw.repositories)) return null;
  if (!Object.keys(raw).every((key) => key === "repositories")) return null;
  if (raw.repositories.length > MAX_GIT_STATE_REPOSITORIES) return null;
  const repositories: GitStateReport["repositories"] = [];
  for (const item of raw.repositories) {
    if (!isObject(item) || !isRepositoryName(item.repository)) return null;
    if (
      !Object.keys(item).every(
        (key) =>
          key === "repository" || key === "branch" || key === "baseBranch" || key === "pushedSha"
      )
    ) {
      return null;
    }
    if (!isBranchName(item.branch) || !isBranchName(item.baseBranch)) return null;
    if (item.pushedSha !== null && !isSha(item.pushedSha)) return null;
    repositories.push({
      repository: item.repository,
      branch: item.branch,
      baseBranch: item.baseBranch,
      pushedSha: item.pushedSha,
    });
  }
  return { repositories };
}

function isTool(v: unknown): v is ChatTool {
  return (
    isObject(v) &&
    isId(v.id) &&
    isId(v.name) &&
    TOOL_STATES.has(v.state as ChatTool["state"]) &&
    isObject(v.input) &&
    isOptionalString(v.errorText) &&
    isOptionalDuration(v.durationMs)
  );
}

function isThinkingLevel(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_LEVEL_LENGTH;
}

function isRuntimeThinking(v: unknown): v is RuntimeThinking {
  return (
    isObject(v) &&
    (v.kind === "effort" || v.kind === "thinking") &&
    Array.isArray(v.levels) &&
    v.levels.length > 0 &&
    v.levels.length <= MAX_THINKING_LEVELS &&
    v.levels.every(isThinkingLevel) &&
    (v.defaultLevel === undefined || isThinkingLevel(v.defaultLevel))
  );
}

function isSources(v: unknown): v is ChatSource[] {
  return (
    Array.isArray(v) &&
    v.every((s) => isObject(s) && typeof s.title === "string" && typeof s.href === "string")
  );
}

function isAgent(v: unknown): v is AgentSession {
  if (!isObject(v) || !isObject(v.manager)) return false;
  const m = v.manager;
  return (
    typeof m.name === "string" &&
    typeof m.model === "string" &&
    isOptionalString(m.runtime) &&
    isOptionalString(m.thinking) &&
    typeof m.step === "string" &&
    ["running", "completed", "queued", "failed"].includes(m.status as string) &&
    isObject(m.stats)
  );
}

/** What is well-formed of a runner's stats. An older runner's tokens are one number, or text. */
function runStats({ tokens, costUsd, context, compactions }: Record<string, unknown>): RunStats {
  const isAmount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const stats: RunStats = {};
  if (isObject(tokens)) {
    const { input, cacheRead, cacheWrite, output } = tokens;
    if (isAmount(input) && isAmount(cacheRead) && isAmount(cacheWrite) && isAmount(output)) {
      stats.tokens = { input, cacheRead, cacheWrite, output };
    }
  }
  if (isAmount(costUsd)) stats.costUsd = costUsd;
  if (isObject(context) && isAmount(context.tokens)) {
    stats.context = {
      tokens: context.tokens,
      ...(isAmount(context.window) && context.window > 0 && { window: context.window }),
    };
  }
  if (isAmount(compactions)) stats.compactions = compactions;
  return stats;
}

/**
 * Checks a runner's model report. A malformed report is rejected; the
 * backend ignores runtime ids it doesn't know when storing it.
 */
export function parseRuntimeModelsReport(raw: unknown): RuntimeModelsReport | null {
  if (!isObject(raw) || !Array.isArray(raw.runtimes)) return null;
  if (raw.runtimes.length > MAX_REPORTED_RUNTIMES) return null;
  const runtimes: RuntimeModelsReport["runtimes"] = [];
  const seen = new Set<string>();
  for (const item of raw.runtimes) {
    if (!isObject(item) || !isId(item.id) || seen.has(item.id)) return null;
    if (!Array.isArray(item.models) || item.models.length > MAX_REPORTED_MODELS) return null;
    seen.add(item.id);
    const models: RuntimeModelsReport["runtimes"][number]["models"] = [];
    const modelIds = new Set<string>();
    for (const model of item.models) {
      if (!isObject(model) || !isId(model.id) || typeof model.name !== "string") return null;
      if (modelIds.has(model.id)) return null;
      if (model.provider !== undefined && !isId(model.provider)) return null;
      if (model.thinking !== undefined && !isRuntimeThinking(model.thinking)) return null;
      modelIds.add(model.id);
      models.push({
        id: model.id,
        name: model.name.slice(0, MAX_ID_LENGTH),
        ...(model.provider !== undefined && { provider: model.provider }),
        ...(model.thinking !== undefined && {
          thinking: {
            kind: model.thinking.kind,
            levels: model.thinking.levels,
            ...(model.thinking.defaultLevel !== undefined && {
              defaultLevel: model.thinking.defaultLevel,
            }),
          },
        }),
      });
    }
    runtimes.push({ id: item.id, models });
  }
  if (raw.endpoints === undefined) return { runtimes };
  if (!Array.isArray(raw.endpoints) || raw.endpoints.length > MAX_REPORTED_ENDPOINTS) return null;
  const endpoints: EndpointReport[] = [];
  for (const item of raw.endpoints) {
    const endpoint = parseEndpointReport(item);
    if (!endpoint) return null;
    endpoints.push(endpoint);
  }
  return { runtimes, endpoints };
}

/** What a runner read from one of the user's endpoints, or why it couldn't. */
function parseEndpointReport(item: unknown): EndpointReport | null {
  if (!isObject(item) || !isUuid(item.id) || typeof item.baseUrl !== "string") return null;
  const { id, baseUrl, reader } = item;
  if (reader !== undefined && !(Number.isSafeInteger(reader) && Number(reader) > 0)) return null;
  const from = { id, baseUrl, ...(reader !== undefined && { reader: Number(reader) }) };
  if (typeof item.error === "string") return { ...from, error: item.error.slice(0, ENDPOINT_LIMITS.error) };
  if (!Array.isArray(item.models) || item.models.length > ENDPOINT_LIMITS.models) return null;
  const models: EndpointModel[] = [];
  const seen = new Set<string>();
  for (const model of item.models) {
    if (!isObject(model) || typeof model.id !== "string" || typeof model.name !== "string") return null;
    if (!model.id || model.id.length > ENDPOINT_LIMITS.modelId || seen.has(model.id)) return null;
    if (!isOptionalSize(model.contextWindow) || !isOptionalSize(model.maxOutputTokens)) return null;
    const { apis } = model;
    if (apis !== undefined && !(Array.isArray(apis) && apis.length > 0 && apis.every(isModelEndpointApi))) return null;
    const efforts = parseEfforts(model.efforts);
    seen.add(model.id);
    models.push({
      id: model.id,
      name: model.name.slice(0, ENDPOINT_LIMITS.modelId),
      ...(apis !== undefined && { apis: [...new Set(apis)] }),
      ...(model.contextWindow !== undefined && { contextWindow: model.contextWindow }),
      ...(model.maxOutputTokens !== undefined && { maxOutputTokens: model.maxOutputTokens }),
      ...(efforts && { efforts }),
    });
  }
  return { ...from, models, ...(item.planOnly === true && { planOnly: true }) };
}

const DIRT_KINDS: readonly unknown[] = [
  "uncommitted",
  "untracked",
  "unpushed",
  "stash",
  "outside",
  "error",
] satisfies RunWorkspaceDirt["kind"][];

/**
 * Checks what a run says it left in its working directory. Undefined when any of
 * it is malformed: "clean" lets the files be deleted, so nothing is guessed.
 */
export function parseWorkspaceState(raw: unknown): RunWorkspaceState | undefined {
  if (!isObject(raw) || typeof raw.clean !== "boolean") return undefined;
  // Unreadable, it counts as not known.
  const copies = Array.isArray(raw.copies) && raw.copies.length <= MAX_WORKSPACE_COPIES && raw.copies.every(isUuid) && { copies: raw.copies as string[] };
  if (raw.dirty === undefined) return { clean: raw.clean, ...copies };
  if (!Array.isArray(raw.dirty) || raw.dirty.length > MAX_WORKSPACE_DIRT) return undefined;
  if (raw.clean && raw.dirty.length) return undefined;
  const dirty: RunWorkspaceDirt[] = [];
  for (const item of raw.dirty) {
    if (!isObject(item) || typeof item.path !== "string" || item.path.length > 4096) return undefined;
    if (!DIRT_KINDS.includes(item.kind)) return undefined;
    if (item.detail !== undefined && (typeof item.detail !== "string" || item.detail.length > 200)) return undefined;
    dirty.push({
      path: item.path,
      kind: item.kind as RunWorkspaceDirt["kind"],
      ...(item.detail !== undefined && { detail: item.detail }),
    });
  }
  return { clean: raw.clean, ...(dirty.length && { dirty }), ...copies };
}

/**
 * Checks the shape of one event received from a runner. Runners are our own
 * code, but they run untrusted model output in a sandbox, so nothing from
 * the network reaches the session reducer unchecked.
 */
export function parseRunnerEvent(raw: unknown): RunnerEvent | null {
  if (!isObject(raw) || !Number.isSafeInteger(raw.seq) || (raw.seq as number) < 1) {
    return null;
  }
  const e = raw as Record<string, unknown> & { seq: number };
  switch (e.type) {
    case "heartbeat":
    case "run-started":
      return { type: e.type, seq: e.seq };
    case "message-start":
      if (!isId(e.messageId) || (e.sources !== undefined && !isSources(e.sources))) return null;
      return {
        type: e.type,
        seq: e.seq,
        messageId: e.messageId,
        ...(e.sources !== undefined && { sources: e.sources }),
      };
    case "reasoning-delta":
    case "text-delta":
      if (!isId(e.messageId) || typeof e.delta !== "string") return null;
      return { type: e.type, seq: e.seq, messageId: e.messageId, delta: e.delta };
    case "reasoning-end":
      if (!isId(e.messageId) || typeof e.duration !== "number" || !(e.duration >= 0)) return null;
      return { type: e.type, seq: e.seq, messageId: e.messageId, duration: e.duration };
    case "tool-updated":
      if (!isId(e.messageId) || !isTool(e.tool)) return null;
      return { type: e.type, seq: e.seq, messageId: e.messageId, tool: e.tool };
    case "message-finish":
      if (!isId(e.messageId)) return null;
      return { type: e.type, seq: e.seq, messageId: e.messageId };
    case "agent-updated":
      if (!isAgent(e.agent)) return null;
      return {
        type: e.type,
        seq: e.seq,
        agent: { ...e.agent, manager: { ...e.agent.manager, stats: runStats(e.agent.manager.stats) } },
      };
    case "session-title":
      if (
        typeof e.title !== "string" ||
        !e.title.trim() ||
        e.title.length > MAX_SESSION_TITLE_CHARS
      ) {
        return null;
      }
      return { type: e.type, seq: e.seq, title: e.title };
    case "file-attached":
      if (!isId(e.messageId) || !isUuid(e.fileId)) return null;
      return { type: e.type, seq: e.seq, messageId: e.messageId, fileId: e.fileId };
    case "user-message-read":
      return isId(e.messageId) ? { type: e.type, seq: e.seq, messageId: e.messageId } : null;
    case "run-finished": {
      if (
        !["completed", "cancelled", "failed"].includes(e.status as string) ||
        !isOptionalString(e.error)
      ) {
        return null;
      }
      const workspace = parseWorkspaceState(e.workspace);
      return {
        type: e.type,
        seq: e.seq,
        status: e.status as "completed" | "cancelled" | "failed",
        ...(typeof e.error === "string" && { error: e.error }),
        ...(workspace && { workspace }),
      };
    }
    default:
      return null;
  }
}
