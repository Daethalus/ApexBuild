// Backend side of the runner contract: authentication and validation of what
// runners send. The wire types live in `@apex/protocol/runner`, shared with
// the runner itself.
import type { RuntimeThinking } from "@apex/protocol/agents";
import { isDeployMcpPath } from "@apex/protocol/deploy-mcp";
import { isBranchName, type GitAccessRequest, type GitStateReport } from "@apex/protocol/git";
import type { AgentSession, ChatSource, ChatTool } from "@apex/protocol/sessions";
import {
  MAX_DEPLOY_ERROR_CHARS,
  MAX_DEPLOY_LOG_CHARS,
  MAX_SESSION_TITLE_CHARS,
  MAX_WORKSPACE_DIRT,
  type RunWorkspaceState,
  type RunWorkspaceDirtKind,
  type BuildStatusReport,
  type DeployStatusReport,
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
const DIRT_KINDS = new Set<RunWorkspaceDirtKind>([
  "uncommitted", "untracked", "unpushed", "stash", "outside", "error",
]);

// PostgreSQL jsonb rejects NUL and unpaired surrogates. A bad optional
// report must never take the run's final batch down with it.
function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !value.includes("\0") && value.isWellFormed();
}

function isWorkspaceState(value: unknown): value is RunWorkspaceState {
  if (!isObject(value) || typeof value.clean !== "boolean" ||
      Object.keys(value).some((k) => k !== "clean" && k !== "dirty")) return false;
  if (value.dirty === undefined) return true;
  return !value.clean && Array.isArray(value.dirty) && value.dirty.length <= MAX_WORKSPACE_DIRT &&
    value.dirty.every((d) =>
      isObject(d) && Object.keys(d).every((k) => ["path", "kind", "detail"].includes(k)) &&
      validText(d.path, 4096) && d.path.length > 0 && DIRT_KINDS.has(d.kind as RunWorkspaceDirtKind) &&
      (d.detail === undefined || validText(d.detail, 200))
    );
}

const isId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_ID_LENGTH;
const isOptionalString = (v: unknown) => v === undefined || typeof v === "string";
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

/**
 * `POST /api/runner/runs/:id/build`: `building`,
 * `succeeded` with the built commit and an output tail, or `failed` with
 * a one-line error, an exit code and an output tail. Unknown keys are
 * rejected, like every other runner report.
 */
export function parseBuildStatusReport(raw: unknown): BuildStatusReport | null {
  if (!isObject(raw)) return null;
  const only = (...keys: string[]) => Object.keys(raw).every((key) => keys.includes(key));
  const logsOk = raw.logs === undefined || (typeof raw.logs === "string" && raw.logs.length <= MAX_DEPLOY_LOG_CHARS);
  switch (raw.type) {
    case "building":
      return only("type") ? { type: "building" } : null;
    case "succeeded":
      if (!isSha(raw.sha) || !logsOk || !only("type", "sha", "logs")) return null;
      return { type: "succeeded", sha: raw.sha, ...(raw.logs !== undefined && { logs: raw.logs as string }) };
    case "failed":
      if (typeof raw.error !== "string" || raw.error.length === 0 || raw.error.length > MAX_DEPLOY_ERROR_CHARS) {
        return null;
      }
      if (raw.exitCode !== undefined && !Number.isSafeInteger(raw.exitCode)) return null;
      if (!logsOk || !only("type", "error", "exitCode", "logs")) return null;
      return {
        type: "failed",
        error: raw.error,
        ...(raw.exitCode !== undefined && { exitCode: raw.exitCode as number }),
        ...(raw.logs !== undefined && { logs: raw.logs as string }),
      };
    default:
      return null;
  }
}

/**
 * Checks the body of `POST /api/runner/runs/:id/deploy`: where the deploy is.
 * Unknown keys are rejected, like every other runner report.
 */
export function parseDeployStatusReport(raw: unknown): DeployStatusReport | null {
  if (!isObject(raw)) return null;
  switch (raw.type) {
    case "building":
      if (!Object.keys(raw).every((key) => key === "type")) return null;
      return { type: "building" };
    case "running":
      if (!isSha(raw.sha)) return null;
      if (!Object.keys(raw).every((key) => key === "type" || key === "sha" || key === "mcpPath")) {
        return null;
      }
      if (raw.mcpPath !== undefined && typeof raw.mcpPath !== "string") return null;
      // A path the rule refuses is dropped, not the report: the app still
      // serves, only without its MCP endpoint.
      if (raw.mcpPath !== undefined && !isDeployMcpPath(raw.mcpPath)) {
        console.warn(`[deploys] Ignoring an invalid MCP path in a running report: ${JSON.stringify(raw.mcpPath).slice(0, 220)}`);
      }
      return {
        type: "running",
        sha: raw.sha,
        ...(isDeployMcpPath(raw.mcpPath) && { mcpPath: raw.mcpPath }),
      };
    case "failed": {
      if (
        typeof raw.error !== "string" ||
        raw.error.length === 0 ||
        raw.error.length > MAX_DEPLOY_ERROR_CHARS
      ) {
        return null;
      }
      if (raw.exitCode !== undefined && !Number.isSafeInteger(raw.exitCode)) return null;
      if (raw.logs !== undefined) {
        if (typeof raw.logs !== "string" || raw.logs.length > MAX_DEPLOY_LOG_CHARS) return null;
      }
      if (
        !Object.keys(raw).every(
          (key) => key === "type" || key === "error" || key === "exitCode" || key === "logs"
        )
      ) {
        return null;
      }
      return {
        type: "failed",
        error: raw.error,
        ...(raw.exitCode !== undefined && { exitCode: raw.exitCode as number }),
        ...(raw.logs !== undefined && { logs: raw.logs as string }),
      };
    }
    default:
      return null;
  }
}

function isTool(v: unknown): v is ChatTool {
  return (
    isObject(v) &&
    isId(v.id) &&
    isId(v.name) &&
    TOOL_STATES.has(v.state as ChatTool["state"]) &&
    isObject(v.input) &&
    isOptionalString(v.errorText)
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
  return { runtimes };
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
      return { type: e.type, seq: e.seq, agent: e.agent };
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
    case "run-finished":
      if (
        !["completed", "cancelled", "failed"].includes(e.status as string) ||
        !isOptionalString(e.error)
      ) {
        return null;
      }
      return {
        type: e.type,
        seq: e.seq,
        status: e.status as "completed" | "cancelled" | "failed",
        ...(isWorkspaceState(e.workspace) && { workspace: e.workspace }),
        ...(typeof e.error === "string" && { error: e.error }),
      };
    default:
      return null;
  }
}
