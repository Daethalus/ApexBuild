// Contract between the backend and a runner (the program that runs in a
// sandbox, see `runner/`). Runners only ever connect *out* to the backend;
// browsers never talk to them. Every runner request carries the run's token
// as `Authorization: Bearer <token>`.
//
//   GET  /api/runner/runs/:id           → `RunnerJob`
//   POST /api/runner/runs/:id/events    `RunnerEventBatch` → `RunnerEventsResponse`
//   POST /api/runner/runs/:id/runtimes  `RuntimeModelsReport` → 204
//   POST /api/runner/runs/:id/tools/:name  `PlatformToolCall` → `PlatformToolResult`
//   POST /api/runner/runs/:id/git/access   `GitAccessRequest` → `GitAccessResponse`
//   POST /api/runner/runs/:id/git/state    `GitStateReport` → 204
//   GET  /api/runner/runs/:id/files/:fileId  the content of one of `RunAssignment.files`
//   POST /api/runner/runs/:id/files?name=<name>  raw body → `UploadFileResponse` (201)
//   GET  /api/runner/runs/:id/commands  Server-Sent Events, one `RunnerCommand` per `data:` line
//   GET  /api/runner/runs/:id/transcript  the transcript `RunAssignment.resume` continues (gzip)
//   PUT  /api/runner/runs/:id/transcript?runtime=<id>&secret=<id>  gzip body → 204: the run's own
//        transcript, and the model secret it was written with, if one was chosen
//   POST /api/runner/runs/:id/model-secrets/:name  { value, id? } → 204: a refreshed secret
//
// A sandbox runs a run or a model check (`DiscoveryAssignment`). The worker
// dispatches both the same way; the runner learns which one it got from
// `GET /api/runner/runs/:id`. A model check only uses `/runtimes`.
//
// The backend validates everything it receives;
// update its validation when adding an event or a
// report.
import type { SandboxIsolation } from "./dispatch.ts";
import type { AssignedFile } from "./files.ts";
import type { GitAuth } from "./git.ts";
import type { AgentRole, RuntimeModel } from "./agents.ts";
import type { AssignedEndpoint, EndpointReport } from "./model-endpoints.ts";
import type { ModelSecretChoice, ModelSecretValues } from "./model-secrets.ts";
import type { RunnerHealth } from "./run-issues.ts";
import type { AgentSession, ChatMessage, ChatSource, ChatTool } from "./sessions.ts";

/**
 * The models a runner can run, per runtime it hosts, with the thinking or
 * effort levels each supports. Sent as soon as the runner starts and then
 * every minute, so the agent model pickers show what this
 * environment actually offers.
 */
export type RuntimeModelsReport = {
  runtimes: RuntimeModelsEntry[];
  /**
   * The models of the user's own endpoints (`modelEndpoints`), or why they
   * couldn't be read. They aren't in `runtimes`: the backend offers them to
   * the endpoint's owner only. Absent from an older runner.
   */
  endpoints?: EndpointReport[];
};

export type RuntimeModelsEntry = {
  /** `RuntimeInfo.id`, e.g. "claude-agent-sdk". */
  id: string;
  models: RuntimeModel[];
};

/**
 * Response of `GET /api/runner/runs/:id`: a run to execute or a model check.
 */
export type RunnerJob =
  | { assignment: RunAssignment }
  | { discovery: DiscoveryAssignment };

/**
 * A model check: the runner reports the models its runtimes offer once, with
 * one `POST /runtimes`, and exits. No agent runs. The backend queues one when
 * the catalog was never reported, when a workspace's model secrets change, or
 * when someone asks for it.
 */
export type DiscoveryAssignment = {
  discoveryId: string;
  /** The workspace's model credentials, as in `RunAssignment.modelSecrets`. */
  modelSecrets: ModelSecretValues;
  /** As in `RunAssignment.modelEndpoints`. */
  modelEndpoints?: AssignedEndpoint[];
};

/** What a runner fetches when it starts. */
export type RunAssignment = {
  runId: string;
  sessionId: string;
  prompt: string;
  /** Conversation so far, ending with the user message `prompt` came from. */
  history: ChatMessage[];
  /** The agent replying, as configured when the run started. */
  agent: AssignedAgent;
  /** manager: a session's agent. worker: a subagent. */
  role: AgentRole;
  /**
   * Appended to the agent's instructions: where it runs, who reads its replies,
   * how its tools work. Written by the backend per role.
   */
  environment: string;
  /** Platform tools this run may call. Empty for none. */
  tools: PlatformToolSpec[];
  /**
   * The session is on its first message and still has the placeholder title
   * cut from it: ask the agent for a short title for `prompt` and report it
   * with a `session-title` event. Absent: the session's title is settled.
   */
  generateTitle?: boolean;
  /**
   * The isolation of the sandbox this attempt runs in, recorded when the run
   * was claimed. `none` means the agent must run guarded (`confinement:
   * "workdir"`); an older backend that doesn't send it also means `none`.
   */
  isolation: SandboxIsolation;
  /**
   * The session's last run worked somewhere else, and an earlier one here:
   * files that are still in the working directory are older than the session.
   */
  filesOutdated?: boolean;
  /**
   * The user gave agents full access to their own computer (`local` mode
   * only), so with isolation `none` it runs unguarded all the same. The
   * backend decides; anything but `true` means guarded.
   */
  fullAccess?: boolean;
  /**
   * The agent runs guarded and the user has a switch for full access,
   * so a message about something guarded mode lacks can point to it.
   */
  fullAccessOffered?: boolean;
  /** Null when the workspace has no repositories: no git tools, no git text. */
  git: GitAssignment | null;
  /**
   * The workspace's model credentials (Settings → Model secrets), by
   * environment variable. The runner sets them before any runtime loads, in
   * place of its own credentials for the same provider (`replaces` in
   * `MODEL_PROVIDERS`). Read when the runner fetches the assignment and never
   * stored with the run. Absent from an older backend: none.
   */
  modelSecrets?: ModelSecretValues;
  /**
   * For each of `agent.runtimes`, in the same order, the user's secrets it can
   * sign in with, best first. The runner tries the next one when a runtime
   * fails before writing any of the reply, and only then the next runtime.
   * Empty for a runtime without any: it uses what is in the environment.
   * Absent from an older backend: `modelSecrets` is all there is.
   */
  secretChoices?: ModelSecretChoice[][];
  /**
   * All of the user's OpenAI-compatible endpoints, for the model report. The
   * one the run's model is at comes with its secret in `secretChoices`. Absent
   * when there are none.
   */
  modelEndpoints?: AssignedEndpoint[];
  /**
   * The workspace's environment variables (Workspace → Environment variables),
   * by name, decrypted for the runner. The
   * runner sets them in its own process environment before any runtime loads,
   * for managers, subagents, task sessions and workflow nodes alike. Read
   * when the runner fetches the assignment and never stored with the run.
   * Absent from an older backend: none.
   */
  environmentVariables?: Record<string, string>;
  /**
   * Files of the session to download into the working directory before the
   * agent starts (see `AssignedFile.path`). The environment text already
   * lists them. Absent from an older backend: none.
   */
  files?: AssignedFile[];
  /**
   * The runtime transcript an earlier run of this session saved, to continue
   * instead of starting a new SDK session from the text history. Absent: there is none that fits this
   * conversation, or an older backend.
   */
  resume?: AssignedResume;
};

/**
 * A transcript to continue: the SDK session (Claude Code's, Pi's) an earlier
 * run of the same Apex session saved with `PUT /transcript`. The runner
 * downloads it with `GET /transcript`.
 */
export type AssignedResume = {
  /** The run that saved it. */
  runId: string;
  /** `RuntimeInfo.id` of the runtime that wrote it; no other runtime can read it. */
  runtime: string;
  /**
   * How many messages at the start of `history` the transcript already
   * holds. The messages after them are new to it.
   */
  covered: number;
  /**
   * Set when the transcript ends in an earlier attempt at this same prompt
   * that stopped before it finished (failed, cancelled, or lost) and whose
   * reply was removed to try again: the run continues that attempt.
   */
  retry?: { error?: string };
  /** The model secret it was written with (`ModelSecretChoice.id`), when one was chosen. */
  secretId?: string;
};

/** Largest transcript a run may save, compressed. */
export const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

export type GitAssignment = {
  /** The branch this session works on unless the agent picks another, e.g. "apex/1a2b3c4d". */
  workBranch: string;
  /** For the commits the runner makes itself, and the clones' user.name/user.email. */
  author: { name: string; email: string };
  /** The session's repositories, cloned before the agent starts. */
  restore: { repository: string; branch: string; baseBranch: string }[];
};

/** Exported for the backend's assignment loader. */
export type { GitAuth };

/** A platform tool as the model sees it. */
export type PlatformToolSpec = {
  /** `^[a-z][a-z0-9_]{0,63}$` */
  name: string;
  description: string;
  /** JSON Schema of the input; always `type: "object"`. */
  inputSchema: Record<string, unknown>;
  /**
   * How long one attempt of a call may wait for the backend, when the tool
   * needs longer than the runner's usual 15 s (a connector's). The
   * runner sends it back as `PlatformToolCall.waitMs`, so the backend knows
   * it may take that long. Older runners ignore it, wait 15 s, and send no
   * `waitMs`: the backend then keeps to its short budget.
   */
  timeoutMs?: number;
};

/** Body of `POST /api/runner/runs/:id/tools/:name`. */
export type PlatformToolCall = {
  /** Unique per call, reused when the runner retries the same call. Max 128 chars. */
  callId: string;
  input: Record<string, unknown>;
  /** How long this attempt waits for the answer: the spec's `timeoutMs`. Absent: 15 s. */
  waitMs?: number;
};

/**
 * Response (200) of `POST /api/runner/runs/:id/tools/:name`. Tool-level problems
 * (bad input, not allowed, not found) are `isError: true` with a message for
 * the model, never an HTTP error.
 */
export type PlatformToolResult = { content: string; isError: boolean };

export type AssignedAgent = {
  id: string;
  name: string;
  instructions: string;
  /**
   * Runtimes to try, in order (never empty): by priority, and among models with
   * the same one, whose turn it is first. The runner moves on to the next one when a runtime isn't available in the runner, or fails before
   * writing any of the reply. Once the reply has started, a failure fails
   * the run.
   */
  runtimes: AssignedRuntime[];
};

export type AssignedRuntime = {
  /** `RuntimeInfo.id`, e.g. "claude-agent-sdk". */
  id: string;
  name: string;
  model: { id: string; name: string };
  /**
   * Thinking or effort level to run the model at (`RuntimeChoice.thinking`).
   * Absent: the runtime's default.
   */
  thinking?: string;
  /**
   * `RuntimeChoice.priority`, which the backend orders them by. Absent in a run
   * queued before there were priorities.
   */
  priority?: number;
};

export type RunnerEventBody =
  /** Proves the runner is alive while it has nothing else to say. */
  | { type: "heartbeat" }
  | { type: "run-started" }
  | { type: "message-start"; messageId: string; sources?: ChatSource[] }
  | { type: "reasoning-delta"; messageId: string; delta: string }
  | { type: "reasoning-end"; messageId: string; duration: number }
  | { type: "text-delta"; messageId: string; delta: string }
  | { type: "tool-updated"; messageId: string; tool: ChatTool }
  | { type: "message-finish"; messageId: string }
  | { type: "agent-updated"; agent: AgentSession }
  /**
   * The title the agent gave the session, when the assignment asked for one
   * (`generateTitle`). At most `MAX_SESSION_TITLE_CHARS`. The backend ignores
   * it if the session's title changed in the meantime.
   */
  | { type: "session-title"; title: string }
  /**
   * Attach a file this run uploaded (`POST /files`) to one of its messages.
   * Sent after the upload succeeded, so it is ordered after the message's
   * `message-start`.
   */
  | { type: "file-attached"; messageId: string; fileId: string }
  /**
   * The agent read a message the user sent while it was working (the `message`
   * command). The backend moves it from the queue into the conversation, after
   * what the run wrote before; the runner ends the message it was writing
   * first, and what the agent writes next is a new one.
   */
  | { type: "user-message-read"; messageId: string }
  | {
      type: "run-finished";
      status: "completed" | "cancelled" | "failed";
      error?: string;
      /** What the working directory holds after the final push. Absent when there was none to check. */
      workspace?: RunWorkspaceState;
    };

/**
 * Whether the session's repositories in a run's working directory hold work that
 * exists nowhere else (docs/runtimes.md §5). Files they ignore don't count, and
 * nothing beside them does: the directory is deleted after the run.
 */
export type RunWorkspaceState = {
  /** Nothing to lose: each of the session's clones is committed, pushed and without a stash. */
  clean: boolean;
  /** Why not, at most `MAX_WORKSPACE_DIRT` entries. Absent when clean. */
  dirty?: RunWorkspaceDirt[];
  /**
   * Ids of the repositories from whose copies on the worker the clones in it
   * borrow: without those copies they are broken. At most
   * `MAX_WORKSPACE_COPIES`. Absent: it isn't known.
   */
  copies?: string[];
};

export type RunWorkspaceDirt = {
  /** Relative to the working directory: a clone. Max 4096 chars. */
  path: string;
  /** `error`: the check failed or took too long, which counts as dirty. `outside`: a file in no clone, from older runners. */
  kind: "uncommitted" | "untracked" | "unpushed" | "stash" | "outside" | "error";
  /** E.g. "3 files" or "2 commits". Max 200 chars. */
  detail?: string;
};

export const MAX_WORKSPACE_DIRT = 20;
export const MAX_WORKSPACE_COPIES = 200;

export type RunnerEvent = RunnerEventBody & {
  /**
   * Per-run sequence number starting at 1. The backend drops duplicates, so
   * a runner may safely resend after a dropped connection.
   */
  seq: number;
};

/**
 * `message`: something the user wrote for the agent to read while it works.
 * Sent again when the runner reconnects, until it reports `user-message-read`:
 * the runner skips ids it already has. One it never reports starts a run of
 * its own when this one ends. Older runners ignore the command.
 */
export type RunnerCommand = { type: "cancel" } | { type: "message"; message: SteeredMessage };

/** A message for an agent that is already working. */
export type SteeredMessage = {
  /** The id the user message gets in the conversation. */
  id: string;
  text: string;
  /** Files it carries, to download into the working directory before the agent gets it. */
  files?: AssignedFile[];
};

/**
 * Body of `POST /api/runner/runs/:id/events`. `health` rides along at most
 * every `RUNNER_HEALTH_INTERVAL_MS` (`./run-issues.ts`); the backend keeps the
 * latest on the run, so a runner that goes silent leaves its last known state
 * behind. An older backend ignores it.
 */
export type RunnerEventBatch = { events: RunnerEvent[]; health?: RunnerHealth };

/**
 * Response to `POST /api/runner/runs/:id/events`.
 * - `ok`: accepted (events at or below `lastSeq` were already received and skipped).
 * - `closed`: the run no longer accepts events (finished, cancelled or timed
 *   out). The runner should stop immediately.
 */
export type RunnerEventsResponse = {
  status: "ok" | "closed";
  /** Highest seq the backend has accepted. */
  lastSeq: number;
  /** A cancel is pending; same as the `cancel` command, for runners that missed it. */
  cancelRequested: boolean;
};

/** Events per request; larger batches are rejected. */
export const MAX_EVENTS_PER_BATCH = 500;

/** Longest title a `session-title` event may carry. */
export const MAX_SESSION_TITLE_CHARS = 80;
