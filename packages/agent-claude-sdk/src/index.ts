// Apex agent built on the Claude Agent SDK. Runs one chat turn with `query()`
// and translates the SDK's message stream into the reply: streamed reasoning
// and text, and the tool calls made along the way.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  createSdkMcpServer,
  deleteSession,
  type EffortLevel,
  type HookInput,
  type HookJSONOutput,
  type ModelInfo,
  type Options,
  type Query,
  query,
  type SDKBackgroundTasksChangedMessage,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import type {
  Agent,
  AgentContext,
  AgentOutcome,
  AgentProgress,
  AgentReply,
  AgentRequest,
  AgentTool,
  CompletionContext,
  CompletionRequest,
} from "@apex/agent";
import {
  credentialEnvNames,
  deniedReadPaths,
  expandHome,
  insideWorkdir,
  isPublicUrl,
} from "@apex/agent/confine";
// A new session gets the earlier turns as text with its prompt; a resumed one
// only what its transcript hasn't seen.
import { buildPrompt, buildResumePrompt } from "@apex/agent/history";
import type { RuntimeModel, RuntimeThinking } from "@apex/protocol/agents";
import { addTokens, NO_TOKENS, type TokenCounts, tokensSince, totalTokens } from "@apex/protocol/sessions";

import { claudeEnv, credentialStaysInEnv, spawnClaude, unsetCredentialsHooks } from "./credentials.ts";
import { REPLAY_MESSAGES, TurnInput } from "./input.ts";
import { readTranscript, sessionUsage, TranscriptStore, type SessionUsage } from "./transcript.ts";

/** Stderr kept per attempt to recognise a start that failed for want of a sandbox. */
const STDERR_TAIL_CHARS = 4_096;
/** How long model discovery may take before the backend falls back to the last report. */
const MODEL_DISCOVERY_TIMEOUT_MS = 20_000;
/**
 * How long a finished reply waits for commands a message of the user's moved to
 * the background: the longest they could have run where Claude started them.
 */
const MOVED_COMMANDS_TIMEOUT_MS = 10 * 60_000;
/** Claude Code needs some 50 ms to end. The SDK kills one that takes longer than 2 s. */
const CLI_EXIT_TIMEOUT_MS = 3_000;
/**
 * Tools of the Claude Code preset that need a host the worker doesn't have:
 * schedules and wakeups outlive a run that exits when the reply is done, and
 * the rest talk to claude.ai or IDE features.
 */
const HOST_ONLY_TOOLS = [
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "PushNotification",
  "RemoteTrigger",
  "DesignSync",
  "ReportFindings",
];

/**
 * Tools of the Claude Code preset that start Claude's in-process subagents:
 * `Agent`/`Task` one at a time, `Workflow` many at once. Each runs on the
 * run's own model and account. Managers delegate to worker agents instead.
 */
const IN_PROCESS_SUBAGENT_TOOLS = ["Agent", "Task", "Workflow"];

/**
 * The CLI's environment. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` stops
 * requests no Apex run needs: besides telemetry and update checks, Claude
 * Code names every session with an extra request on the run's model (a
 * title Apex never reads; the runner makes its own). The runner's
 * environment can turn it back on. Of the model credentials it has only
 * Claude Code's own (`./credentials.ts`).
 */
function cliEnv(extra: NodeJS.ProcessEnv = {}, credential?: string): NodeJS.ProcessEnv {
  return {
    ...claudeEnv(credential),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? "1",
    CLAUDE_AGENT_SDK_CLIENT_APP: "apex-runner/0.1.0",
    ...extra,
  };
}

/**
 * Which Claude Code to start, for every `query()`. The SDK finds its own
 * binary in `node_modules`; a packaged app can't start one from inside its
 * asar archive and says where the unpacked copy is with `APEX_CLAUDE_PATH`.
 * It gets its credential from a pipe (`./credentials.ts`).
 */
export function cliOptions(
  stderr?: (data: string) => void
): Pick<Options, "pathToClaudeCodeExecutable" | "settingsDelivery" | "spawnClaudeCodeProcess"> {
  const file = process.env.APEX_CLAUDE_PATH?.trim();
  return {
    ...(file && { pathToClaudeCodeExecutable: file }),
    // The SDK's default, spelled out: it warns on stderr about a process it
    // doesn't start itself without one.
    settingsDelivery: "argv",
    spawnClaudeCodeProcess: spawnClaude(stderr),
  };
}

/**
 * Shell tools a guarded run gets while Claude Code's OS sandbox is available:
 * Bash, which the sandbox wraps, and stopping its background tasks. The
 * PowerShell and Monitor tools run commands the sandbox setting doesn't
 * describe, so guarded runs never get them.
 */
const GUARDED_SHELL_TOOLS = ["Bash", "TaskStop"];

/** Tools that take paths, checked by the guarded-mode hook. */
const FILE_TOOLS = new Set(["Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "LSP"]);

/**
 * Tools a guarded run may use. Anything else is disallowed, so a tool added
 * to the preset later never reaches the host unchecked. Shell tools are added
 * while Claude Code's OS sandbox is available.
 */
const GUARDED_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "WebSearch",
  "WebFetch",
  "TodoWrite",
];

/**
 * Sites guarded shell commands may reach when `APEX_SHELL_ALLOWED_DOMAINS`
 * doesn't say: the package registries and GitHub.
 */
const DEFAULT_SHELL_ALLOWED_DOMAINS = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
];

/** Platform tools are exposed as `mcp__apex__<name>`; events use the bare name. */
const PLATFORM_PREFIX = "mcp__apex__";

const bareToolName = (name: string) =>
  name.startsWith(PLATFORM_PREFIX) ? name.slice(PLATFORM_PREFIX.length) : name;

/** A platform tool's input schema as Zod, or null when it isn't an object schema Zod can build. */
export function platformToolShape(inputSchema: Record<string, unknown>) {
  try {
    const schema = z.fromJSONSchema(inputSchema);
    return schema instanceof z.ZodObject ? schema.shape : null;
  } catch {
    return null;
  }
}

/**
 * The backend's platform tools as an in-process MCP server. Each call is
 * forwarded to the backend through the tool's `execute`. A tool whose
 * schema doesn't convert (a workspace connector's, written by a third
 * party) is left out and logged, rather than
 * failing the run.
 */
function platformServer(tools: AgentTool[], signal: AbortSignal, log: (...parts: unknown[]) => void) {
  const usable = tools.flatMap((t) => {
    const shape = platformToolShape(t.inputSchema);
    if (!shape) {
      log(`[claude] Leaving out platform tool ${t.name}: its input schema isn't an object schema Zod can build.`);
      return [];
    }
    return [
      tool(t.name, t.description, shape, async (args) => {
        const r = await t.execute(args as Record<string, unknown>, signal);
        return { content: [{ type: "text", text: r.text }], isError: r.isError };
      }),
    ];
  });
  if (!usable.length) return undefined;
  return createSdkMcpServer({ name: "apex", version: "1.0.0", tools: usable });
}

/**
 * How this runtime ends a turn (`runTurn`), which overrides what Claude Code's
 * tool descriptions promise about background tasks waking the model later.
 */
const BACKGROUND_TASKS = `# Background tasks

Your turn ends when you reply without calling a tool. Whatever still runs in the background then (commands started with \`run_in_background\`, monitors, background agents) is stopped and won't wake you again, whatever the tool descriptions say. Before you reply, wait for anything whose result you need.

The user can send you messages while you work. A command you are waiting for then moves to the background, so that you read the message right away. It goes on there, and you are told when it ends.`;

function systemPrompt(request: AgentRequest) {
  return [request.instructions.trim(), request.environment, BACKGROUND_TASKS]
    .filter(Boolean)
    .join("\n\n");
}

export function createAgent(): Agent {
  return { confinements: ["sandbox", "workdir"], listModels, run: runTurn, complete };
}

/**
 * One tool-less answer, without thinking: no tools, prompts, session or host
 * settings, as in model discovery. Claude Code still describes its working
 * directory to the model (git status, memory), so it runs in an empty one.
 * The SDK has no output limit to set, so `maxTokens` is left to the
 * instructions.
 */
async function complete(request: CompletionRequest, context: CompletionContext): Promise<string> {
  const { signal } = context;
  if (signal.aborted) throw new Error("Aborted.");
  const cwd = await mkdtemp(path.join(tmpdir(), "apex-complete-"));
  let run: Query | undefined;
  const onAbort = () => run?.close();
  signal.addEventListener("abort", onAbort, { once: true });
  let text = "";
  let apiError: string | undefined;
  let result: SDKResultMessage | undefined;
  try {
    run = query({
      prompt: request.prompt,
      options: {
        model: request.model.id,
        systemPrompt: request.instructions,
        thinking: { type: "disabled" },
        tools: [],
        allowedTools: [],
        permissionMode: "dontAsk",
        permissionPrompts: "none",
        settingSources: [],
        settings: { autoMemoryEnabled: false, includeGitInstructions: false },
        strictMcpConfig: true,
        persistSession: false,
        verbatimPrompts: true,
        maxTurns: 1,
        cwd,
        env: cliEnv({}, request.credential),
        ...cliOptions(),
      },
    });
    if (signal.aborted) onAbort();
    for await (const message of run) {
      if (message.type === "assistant" && !message.parent_tool_use_id) {
        const blockText = message.message.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("");
        if (message.error) apiError = describeApiError(message.error, blockText);
        else text += blockText;
      } else if (message.type === "result") {
        result = message;
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    run?.close();
    // The CLI may still be exiting and holding the folder open (Windows).
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
  if (signal.aborted) throw new Error("Aborted.");
  const outcome = outcomeOf(result, apiError);
  if (outcome.status === "failed") throw new Error(outcome.error);
  return text;
}

/**
 * An attempt's confinement: guarded (`workdir`) runs with Claude Code's
 * working-directory blocks, the hook and its OS sandbox; `noShell` is the
 * retry after that sandbox turned out to be unavailable on this host.
 * `fresh`: start a new session even though a transcript was given, the retry
 * after the saved session couldn't be continued.
 */
type Attempt = { guarded: boolean; noShell: boolean; fresh: boolean };

/** One task Claude Code runs in the background (`background_tasks_changed`). */
type BackgroundTask = SDKBackgroundTasksChangedMessage["tasks"][number];

/**
 * The attempt's session: the saved transcript (`request.resume`) when there
 * is one and it reads, else a new session with the text history. Its store
 * keeps the run's transcript (`context.transcript`); without either there is
 * no store and Claude Code keeps no session file.
 */
async function openSession(
  request: AgentRequest,
  context: AgentContext,
  cwd: string,
  fresh: boolean
): Promise<{ store?: TranscriptStore; prompt: string }> {
  let saved: Awaited<ReturnType<typeof readTranscript>> | undefined;
  if (request.resume && !fresh) {
    try {
      saved = await readTranscript(request.resume.transcript, cwd);
    } catch (err) {
      context.log(`[claude] Can't continue the saved session (${errorMessage(err)}); starting a new one.`);
    }
  }
  if (!saved && !context.transcript) return { prompt: buildPrompt(request) };
  let store: TranscriptStore;
  try {
    store = await TranscriptStore.open(context.transcript, cwd, saved);
  } catch (err) {
    // The session still runs; only the transcript is lost.
    context.log(`[claude] Can't write the transcript: ${errorMessage(err)}`);
    store = await TranscriptStore.open(undefined, cwd, saved);
  }
  return {
    store,
    prompt: saved && request.resume ? buildResumePrompt(request, request.resume) : buildPrompt(request),
  };
}

/** The session options for `store`: resume it, or start one it records. */
function sessionOptions(store: TranscriptStore | undefined) {
  if (!store) return { persistSession: false };
  return {
    // The store only receives what Claude Code writes to its own session file.
    persistSession: true,
    sessionStore: store,
    // Each entry reaches the transcript as it is written, so the worker's
    // saves during the run have it.
    sessionStoreFlush: "eager" as const,
    ...(store.resumed ? { resume: store.sessionId } : { sessionId: store.sessionId }),
  };
}

/** No "Co-Authored-By: Claude" on the commits, nor "Generated with" on the pull requests, agents make. */
const NO_ATTRIBUTION = { commit: "", pr: "" };

/** The options that differ between guarded and sandbox runs. */
function confinementOptions(
  request: AgentRequest,
  attempt: Attempt,
  dirs: { workdir: string; tmp: string; claudeTmp: string }
) {
  if (!attempt.guarded) {
    return {
      // Every Claude Code tool (shell, files, web, subagents, …): the sandbox
      // contains it, or the user gave agents full access. Managers delegate to worker agents instead of Claude's
      // in-process subagents.
      tools: { type: "preset" as const, preset: "claude_code" as const },
      disallowedTools: [
        ...HOST_ONLY_TOOLS,
        ...(request.builtinSubagents ? [] : IN_PROCESS_SUBAGENT_TOOLS),
      ],
      // Unattended, and guarding the machine isn't this runtime's job: every call runs without
      // approval, nothing waits for a human.
      permissionMode: "bypassPermissions" as const,
      allowDangerouslySkipPermissions: true,
      // Commands must not be wrapped in Claude
      // Code's own (on Windows, a separate account with its own file rules).
      sandbox: { enabled: false },
      settings: { attribution: NO_ATTRIBUTION },
      ...(credentialStaysInEnv(process.env) && { hooks: unsetCredentialsHooks }),
    };
  }
  const subagents = request.builtinSubagents ? ["Agent"] : [];
  return {
    // Only the tools guarded mode accounts for: a tool added to the preset
    // later never reaches the host unchecked.
    tools: [...GUARDED_TOOLS, ...(attempt.noShell ? [] : GUARDED_SHELL_TOOLS), ...subagents],
    // Edits inside the working directory need no approval; anything else
    // that would ask is denied at once (permissionPrompts: "none").
    permissionMode: "acceptEdits" as const,
    allowedTools: ["WebSearch", "WebFetch", "TodoWrite", "mcp__apex", ...subagents],
    settings: {
      attribution: NO_ATTRIBUTION,
      permissions: {
        // Claude Code's own confinement of its file tools (Read, Grep, Glob,
        // LSP, Write, Edit, NotebookEdit): no allow rule lifts it, and it
        // understands `~` and links. Its temp folder holds output it asks
        // the model to read.
        blockReadsOutsideWorkingDirectories: true,
        blockWritesOutsideWorkingDirectories: true,
        blockReadsExemptPaths: [dirs.claudeTmp],
      },
    },
    hooks: guardedHooks(dirs.workdir),
    // Commands run only in Claude Code's OS sandbox: writes stay in the
    // working directory, the deny list is unreadable (except this run's own
    // directories), network reaches the allowed domains, and credentials are
    // hidden. Without the sandbox, no shell at all.
    sandbox: attempt.noShell
      ? { enabled: false }
      : {
          enabled: true,
          autoAllowBashIfSandboxed: true,
          allowUnsandboxedCommands: false,
          failIfUnavailable: true,
          filesystem: {
            denyRead: deniedReadPaths(),
            allowRead: [...new Set([dirs.workdir, dirs.tmp])],
          },
          network: { allowedDomains: shellAllowedDomains() },
          credentials: credentialEnvVars(),
        },
  };
}

/** The sites guarded shell commands may reach, from the runner's settings. */
function shellAllowedDomains(): string[] {
  const configured = process.env.APEX_SHELL_ALLOWED_DOMAINS?.trim();
  if (!configured) return DEFAULT_SHELL_ALLOWED_DOMAINS;
  return configured
    .split(",")
    .map((domain) => domain.trim())
    .filter(Boolean);
}

/**
 * The credentials the shell sandbox must hide. Claude Code's setting takes
 * exact names, so the runtime lists them.
 */
function credentialEnvVars() {
  return {
    envVars: credentialEnvNames().map((name) => ({ name, mode: "deny" as const })),
  };
}

/** Guarded-mode hook output: refuse the call. */
function deny(reason: string): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/** No decision: Claude Code's own permission checks decide. */
const NO_DECISION: HookJSONOutput = { continue: true };

/**
 * Guarded mode's PreToolUse hook, a second check behind Claude Code's own
 * `blockReadsOutsideWorkingDirectories` / `blockWritesOutsideWorkingDirectories`:
 * file tools are refused paths outside the working directory, and WebFetch
 * non-public addresses. It only ever denies. An explicit allow would skip
 * Claude Code's checks (protected paths such as `.git/hooks`, say).
 */
function guardedHooks(workdir: string) {
  return {
    PreToolUse: [
      {
        // A hook that fails must block the call, never let it through.
        onFailure: "block" as const,
        hooks: [
          async (input: HookInput): Promise<HookJSONOutput> => {
            if (input.hook_event_name !== "PreToolUse") return NO_DECISION;
            const args =
              typeof input.tool_input === "object" && input.tool_input !== null
                ? (input.tool_input as Record<string, unknown>)
                : {};
            if (FILE_TOOLS.has(input.tool_name)) {
              for (const target of fileArguments(input.tool_name, args)) {
                if (!(await insideWorkdir(workdir, expandHome(target)))) {
                  return deny(`"${target}" is outside the working directory.`);
                }
              }
              return NO_DECISION;
            }
            if (input.tool_name === "WebFetch") {
              const url = typeof args.url === "string" ? args.url : "";
              if (!(await isPublicUrl(url))) {
                return deny("Only public http(s) URLs can be fetched.");
              }
            }
            return NO_DECISION;
          },
        ],
      },
    ],
  };
}

/**
 * The paths a file tool call reads or writes. Grep's `pattern` is a regex and
 * its `glob` only filters below `path`, so neither is a path; Glob's
 * `pattern` is one when it is absolute.
 */
function fileArguments(tool: string, args: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const key of ["file_path", "notebook_path", "path"]) {
    const value = args[key];
    if (typeof value === "string" && value) values.push(value);
  }
  if (tool === "Glob" && typeof args.pattern === "string") {
    const prefix = absoluteGlobPrefix(expandHome(args.pattern));
    if (prefix) values.push(prefix);
  }
  return values;
}

/** The literal directory an absolute glob starts in, e.g. `/etc/*` → `/etc`. */
function absoluteGlobPrefix(pattern: string): string | undefined {
  if (!path.isAbsolute(pattern)) return undefined;
  const magic = pattern.search(/[*?[{]/);
  const prefix = magic === -1 ? pattern : pattern.slice(0, magic);
  return prefix || path.parse(pattern).root;
}

/**
 * Whether a failed start says Claude Code's OS sandbox can't run here. The
 * result's `startup_failure_reason` is the reliable signal; failures that end
 * with stderr alone are matched on their text.
 */
function looksLikeMissingSandbox(text: string): boolean {
  return (
    /sandbox|bubblewrap|bwrap/i.test(text) &&
    /unavailable|not available|required|not installed|missing|not supported|can't|cannot/i.test(
      text
    )
  );
}

/** Calls `mark` before anything is written to the reply. */
function trackWrites(reply: AgentReply, mark: () => void): AgentReply {
  return {
    beginThinking: () => (mark(), reply.beginThinking()),
    thinking: (delta) => (mark(), reply.thinking(delta)),
    beginText: () => (mark(), reply.beginText()),
    text: (delta) => (mark(), reply.text(delta)),
    endBlock: () => reply.endBlock?.(),
    tool: (tool) => (mark(), reply.tool(tool)),
    toolStarted: (id) => reply.toolStarted?.(id),
    toolResult: (id, output, isError) => (mark(), reply.toolResult(id, output, isError)),
    userMessageRead: (id) => (mark(), reply.userMessageRead?.(id)),
  };
}

/**
 * The models this worker's SDK offers. The SDK answers this from the CLI's
 * initialization result, so it reflects the installed version and account.
 *
 * The prompt is a stream that never yields a message, so the CLI starts and
 * answers, but sends no model request. A string prompt, even an empty one,
 * becomes a user message ("(no content)") that the CLI sends to the default
 * model, and runners discover models every minute of every run.
 */
async function listModels(): Promise<RuntimeModel[]> {
  return askClaudeCode(cliEnv(), async (run) => {
    const models = await withTimeout(
      run.supportedModels(),
      MODEL_DISCOVERY_TIMEOUT_MS,
      "The Claude Agent SDK didn't report its models in time."
    );
    return runtimeModelsOf(models);
  });
}

/** What Claude Code says about its sign-in and the plan's limits, as it came. */
export type ClaudePlanAnswer = { usage: unknown; account: unknown };

/**
 * The plan limits of the sign-in runs use, asked of Claude Code: only it can
 * read the keychain and refresh its short-lived token. No model is asked. Null
 * when the SDK has no such API any more: it is marked experimental.
 */
export async function planUsage(): Promise<ClaudePlanAnswer | null> {
  // Without "nonessential" traffic Claude Code doesn't ask for the limits
  // either, and answers as if there were none. So its parts are turned off.
  const env = cliEnv({
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined,
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_GROWTHBOOK: "1",
  });
  return askClaudeCode(env, async (run) => {
    const api = run as Partial<Pick<Query, "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET">>;
    if (typeof api.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== "function") return null;
    const [usage, account] = await Promise.all([
      api.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      run.accountInfo(),
    ]);
    return { usage, account };
  });
}

/**
 * Ask Claude Code itself something, in a session that never gets a message, and
 * end it. Returns once it has ended: whoever asked may exit next, and what is
 * left of its processes is then killed. Claude Code would leave the session's
 * files in `~/.claude/sessions`, one of them a key.
 */
async function askClaudeCode<T>(env: NodeJS.ProcessEnv, ask: (run: Query) => Promise<T>): Promise<T> {
  let release = () => {};
  const closed = new Promise<void>((resolve) => (release = resolve));
  async function* noMessages(): AsyncGenerator<SDKUserMessage> {
    await closed;
  }
  const { spawnClaudeCodeProcess: start, ...cli } = cliOptions();
  let ended: Promise<void> | undefined;
  const run = query({
    prompt: noMessages(),
    options: {
      includePartialMessages: true,
      // Read-only: no tools, prompts, session or host settings.
      tools: [],
      allowedTools: [],
      permissionMode: "dontAsk",
      permissionPrompts: "none",
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      verbatimPrompts: true,
      maxTurns: 1,
      env,
      ...cli,
      spawnClaudeCodeProcess: (options) => {
        const child = start!(options);
        ended = new Promise((resolve) => {
          child.once("exit", () => resolve());
          child.once("error", () => resolve());
        });
        return child;
      },
    },
  });
  try {
    return await ask(run);
  } finally {
    release();
    run.close();
    if (ended) await Promise.race([ended, delay(CLI_EXIT_TIMEOUT_MS, undefined, { ref: false })]);
  }
}

/**
 * Models the SDK stops listing once their successor is out, though Claude
 * Code still runs them by id: with an API key or OAuth token it lists only the
 * latest of each family. Without them here, an SDK update would drop them from
 * the catalog and the backend would skip them in every agent that chose one.
 */
const PREVIOUS_MODELS: Record<string, string> = {
  "claude-opus-5-6": "claude-opus-5-5",
  "claude-sonnet-5-6": "claude-sonnet-5-5",
};

/** The catalog entries for the models the SDK reports, by canonical id. */
export function runtimeModelsOf(models: ModelInfo[]): RuntimeModel[] {
  // Aliases (opus, sonnet, …) resolve to the same canonical id as an
  // explicit entry. The "default" alias is kept only as a fallback so a
  // model reached solely through it still appears.
  const byId = new Map<string, RuntimeModel>();
  const ordered = [
    ...models.filter((model) => model.value !== "default"),
    ...models.filter((model) => model.value === "default"),
  ];
  const add = (id: string, model: ModelInfo) => {
    if (byId.has(id)) return;
    // Claude Code only talks to Anthropic.
    byId.set(id, { id, name: modelName(id) ?? model.displayName, provider: "anthropic", ...thinkingOf(model) });
  };
  for (const model of ordered) {
    const id = model.resolvedModel ?? model.value;
    if (id && model.displayName) add(id, model);
  }
  // After every reported model, so the SDK's own entry wins.
  for (const model of ordered) {
    const previous = PREVIOUS_MODELS[model.resolvedModel ?? model.value];
    if (previous) add(previous, model);
  }
  return [...byId.values()];
}

/**
 * "Claude Opus 5.6" for `claude-opus-5-6`. The SDK's display name depends on
 * the credentials: a claude.ai login gets "Opus 5.6", but an API key or OAuth
 * token, which runners use, gets a bare "Opus". Undefined for an id of another
 * shape, which keeps the SDK's name.
 */
function modelName(id: string): string | undefined {
  const match = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!match) return undefined;
  const [, family, major, minor] = match;
  return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`;
}

const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The configured effort, if the SDK knows it. A level the model doesn't
 * support is downgraded by Claude Code itself.
 */
const effortOf = (level: string | undefined): EffortLevel | undefined =>
  EFFORT_LEVELS.find((effort) => effort === level);

/** The effort levels the SDK reports, in its display order. */
function thinkingOf(model: ModelInfo): { thinking?: RuntimeThinking } {
  const levels = model.supportedEffortLevels;
  if (!levels?.length) return {};
  return { thinking: { kind: "effort", levels } };
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runTurn(request: AgentRequest, context: AgentContext): Promise<AgentOutcome> {
  const { progress, signal } = context;
  /** Something reached the user: from then on a guarded retry isn't clean. */
  let replied = false;
  const reply = trackWrites(context.reply, () => {
    replied = true;
  });

  let run: Query | undefined;
  // Stop with `interrupt()`: it ends generation right away, whereas aborting
  // the SDK's AbortController lets the current turn run to completion first.
  // `close()` is the fallback if the interrupt doesn't settle.
  const onAbort = () => {
    run?.interrupt().catch(() => run?.close());
    setTimeout(() => run?.close(), 2_000).unref();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  /** API message ids whose text and thinking already arrived as stream events. */
  const streamed = new Set<string>();
  let currentApiMessageId = "";
  let result: SDKResultMessage | undefined;
  /** Error text from a synthetic assistant message (auth failure, rate limit, …). */
  let apiError: string | undefined;
  /**
   * What Claude Code runs in the background right now (shell commands started
   * with `run_in_background`, monitors, background subagents), as its latest
   * `background_tasks_changed` level says.
   */
  let background: BackgroundTask[] = [];
  /** Commands Claude Code runs while the model waits for them, by task id. */
  const foreground = new Set<string>();
  /**
   * Those moved to the background so that the model reads what the user sent.
   * It didn't choose to leave them running, so the reply waits for them.
   */
  const moved = new Set<string>();
  /** The current attempt's input. */
  let input: TurnInput | undefined;
  /** The result of the reply to everything the model has read so far, once it is done. */
  let answer: SDKResultMessage | undefined;

  /**
   * Let the model read a message before the command it waits for ends. Claude
   * Code can only move a command once it says that it runs, some seconds after
   * its start; a quicker one ends by itself first.
   */
  const stepAside = () => {
    if (!input?.waiting || !foreground.size) return;
    for (const id of foreground) moved.add(id);
    foreground.clear();
    run?.backgroundTasks().catch((err) => {
      context.log(`[claude] Couldn't move the running commands to the background: ${errorMessage(err)}`);
    });
  };

  /** Tokens of the run so far: its responses added up, until a result has them all (subagents' too). */
  let used = NO_TOKENS;
  /** The response being streamed. */
  let response = NO_TOKENS;
  let contextTokens: number | undefined;
  let contextWindow: number | undefined;
  let compactions = 0;

  /** Report what this run used: the totals of a resumed session include its earlier runs. */
  const reportUsage = (total: SessionUsage) => {
    // Lower totals didn't go on from the saved ones (a failed start reports zeros).
    const saved = store?.before;
    const before =
      saved && totalTokens(total.tokens) >= totalTokens(saved.tokens) ? saved : { tokens: NO_TOKENS, costUsd: 0 };
    used = tokensSince(total.tokens, before.tokens);
    progress({ tokens: used, costUsd: Math.max(0, total.costUsd - before.costUsd) });
  };

  const contextUse = (): Pick<AgentProgress, "context"> =>
    contextTokens === undefined
      ? {}
      : { context: { tokens: contextTokens, ...(contextWindow && { window: contextWindow }) } };

  /** Before the result, only its hooks hear from Claude Code how much the model can hold. */
  const readContextWindow = async (input: HookInput): Promise<HookJSONOutput> => {
    // A subagent's model may be another one.
    if (!input.agent_id && input.context_window) {
      contextWindow = input.context_window.context_window_size;
      progress(contextUse());
    }
    return NO_DECISION;
  };

  /** The model answers: it has read what Claude Code took up since its last response. */
  const readMessages = () => {
    for (const id of input?.answered() ?? []) {
      answer = undefined;
      reply.userMessageRead?.(id);
    }
  };

  const handle = (message: SDKMessage) => {
    input?.observe(message);
    switch (message.type) {
      case "system":
        // A level, not edges: each message replaces the whole set.
        if (message.subtype === "background_tasks_changed") background = message.tasks;
        else if (message.subtype === "task_started") {
          if (message.is_backgrounded === false && !message.parent_task_id) foreground.add(message.task_id);
          stepAside();
        } else if (message.subtype === "task_notification") foreground.delete(message.task_id);
        else if (message.subtype === "status" && message.status === "compacting") {
          progress({ step: "Summarizing the conversation" });
        } else if (message.subtype === "compact_boundary") {
          compactions++;
          contextTokens = message.compact_metadata.post_tokens ?? contextTokens;
          progress({ compactions, ...contextUse() });
        }
        return;

      case "stream_event": {
        if (message.parent_tool_use_id) return;
        const event = message.event;
        if (event.type === "message_start") {
          readMessages();
          currentApiMessageId = event.message.id;
          response = withUsage(NO_TOKENS, event.message.usage);
        } else if (event.type === "message_delta") {
          response = withUsage(response, event.usage);
        } else if (event.type === "message_stop") {
          used = addTokens(used, response);
          contextTokens = totalTokens(response);
          progress({ tokens: used, ...contextUse() });
        } else if (event.type === "content_block_start") {
          const block = event.content_block;
          if (block.type === "thinking") {
            reply.beginThinking();
            progress({ step: "Thinking" });
          } else if (block.type === "text") {
            reply.beginText();
            progress({ step: "Writing the reply" });
          } else if (block.type === "tool_use") {
            const name = bareToolName(block.name);
            reply.tool({ id: block.id, name, state: "input-streaming", input: {} });
            progress({ step: `Running ${name}` });
          }
        } else if (event.type === "content_block_delta") {
          if (event.delta.type === "thinking_delta") {
            reply.thinking(event.delta.thinking);
            streamed.add(currentApiMessageId);
          } else if (event.delta.type === "text_delta") {
            reply.text(event.delta.text);
            streamed.add(currentApiMessageId);
          }
        } else if (event.type === "content_block_stop") {
          reply.endBlock?.();
        }
        return;
      }

      case "assistant": {
        if (message.parent_tool_use_id) return;
        const blocks = message.message.content;
        if (message.error) {
          const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
          apiError = describeApiError(message.error, text);
          return;
        }
        const alreadyStreamed = streamed.has(message.message.id);
        for (const block of blocks) {
          if (block.type === "tool_use") {
            reply.tool({
              id: block.id,
              name: bareToolName(block.name),
              state: "input-available",
              input: toRecord(block.input),
            });
            // The SDK doesn't say when it runs, only that its input is complete.
            reply.toolStarted?.(block.id);
          } else if (!alreadyStreamed && block.type === "text") {
            reply.beginText();
            reply.text(block.text);
            reply.endBlock?.();
          } else if (!alreadyStreamed && block.type === "thinking") {
            reply.thinking(block.thinking);
            reply.endBlock?.();
          }
        }
        return;
      }

      case "user": {
        if (message.parent_tool_use_id || ("isReplay" in message && message.isReplay)) return;
        const content = message.message.content;
        if (typeof content === "string") return;
        for (const block of content) {
          if (block.type === "tool_result") {
            reply.toolResult(block.tool_use_id, toolResultText(block.content), !!block.is_error);
            progress({ step: "Reading the results" });
          }
        }
        return;
      }

      case "result":
        result = message;
        if (
          message.subtype !== "success" &&
          message.startup_failure_reason === "sandbox_required_unavailable"
        ) {
          sandboxMissing = true;
        }
        reportUsage(sessionUsage(message.modelUsage, message.total_cost_usd));
        contextWindow = message.modelUsage[request.model.id]?.contextWindow ?? contextWindow;
        progress(contextUse());
        return;
    }
  };

  /** Claude Code's own temp folder for this run (shell state, command output). */
  let claudeTmp: string | undefined;
  /** This attempt's start failed because Claude Code's OS sandbox can't run here. */
  let sandboxMissing = false;
  /** The end of this attempt's stderr, for start failures reported there alone. */
  let stderrTail = "";
  /** The current attempt's session. */
  let store: TranscriptStore | undefined;
  /**
   * Sessions Claude Code started in its own config folder (the host's, on a
   * worker that isn't a sandbox), removed after the run. A resumed session
   * lives in a temporary folder the SDK removes itself.
   */
  const started: { id: string; cwd: string }[] = [];
  try {
    // A private folder per run, removed afterwards. The default, the shared
    // %TEMP%\claude (or /tmp/claude), belongs to whatever Claude Code installs
    // the host has, and their Windows sandbox locks it down: the shell tools
    // failed there with EPERM before running anything.
    claudeTmp = await mkdtemp(path.join(tmpdir(), "apex-claude-"));
    const server = platformServer(request.tools, signal, (...parts) => context.log(...parts));
    const effort = effortOf(request.thinking);
    if (request.thinking && !effort) {
      context.log(`Unknown effort level "${request.thinking}"; using the model's default.`);
    }
    const guarded = request.confinement === "workdir";
    let attempt: Attempt = { guarded, noShell: false, fresh: false };
    // Claude Code takes working directories as written and counts a path
    // through a link as outside them (macOS's /tmp → /private/tmp, say), so
    // guarded runs get the real paths.
    const dirs = {
      workdir: guarded ? await realpath(context.workdir) : context.workdir,
      tmp: await realpath(tmpdir()),
      claudeTmp: await realpath(claudeTmp),
    };

    for (;;) {
      const env = cliEnv({ CLAUDE_CODE_TMPDIR: claudeTmp }, request.credential);
      // Guarded mode doesn't bypass permissions. Without it, Claude Code
      // refuses to skip them as root (the usual user in a sandbox container)
      // unless it is told it runs in a sandbox. Only root needs that: with full
      // access to someone's own computer it wouldn't be true, and commands
      // inherit it.
      if (attempt.guarded) delete env.IS_SANDBOX;
      else if (process.getuid?.() === 0) env.IS_SANDBOX = process.env.IS_SANDBOX ?? "1";

      result = undefined;
      answer = undefined;
      apiError = undefined;
      // The level is per CLI process, and each attempt starts a new one.
      background = [];
      foreground.clear();
      sandboxMissing = false;
      stderrTail = "";
      let failure: unknown;
      const session = await openSession(request, context, dirs.workdir, attempt.fresh);
      store = session.store;
      if (store && !store.resumed) started.push({ id: store.sessionId, cwd: dirs.workdir });
      const confinement = confinementOptions(request, attempt, dirs);
      const turnInput = new TurnInput(session.prompt);
      input = turnInput;
      let stopListening = () => {};
      let givingUp: ReturnType<typeof setTimeout> | undefined;
      try {
        run = query({
          prompt: turnInput.messages(),
          options: {
            ...cliOptions((data) => {
              stderrTail = (stderrTail + data).slice(-STDERR_TAIL_CHARS);
              for (const line of data.split(/\r?\n/))
                if (line.trim()) context.log("[claude]", line);
            }),
            model: request.model.id,
            systemPrompt: systemPrompt(request),
            thinking: { type: "adaptive", display: "summarized" },
            // Guides how deep adaptive thinking goes; unset, the model's default.
            ...(effort && { effort }),
            includePartialMessages: true,
            ...confinement,
            hooks: { ...confinement.hooks, PostToolUse: [{ hooks: [readContextWindow] }] },
            ...(server && { mcpServers: { apex: server } }),
            permissionPrompts: "none" as const,
            // Isolated from the host's Claude Code setup (settings, CLAUDE.md, MCP, sessions).
            settingSources: [],
            strictMcpConfig: true,
            ...sessionOptions(store),
            // The prompt is user text: no slash commands or @file expansion.
            verbatimPrompts: true,
            extraArgs: REPLAY_MESSAGES,
            cwd: dirs.workdir,
            env,
          },
        });
        if (signal.aborted) onAbort();
        stopListening =
          context.steering?.listen((message) => {
            turnInput.push(message);
            stepAside();
          }) ?? stopListening;
        // Thinking is adaptive: Claude decides how deep to go, guided by the
        // effort when one is configured. Report it next to the model so the
        // workers page shows what the run is doing.
        progress({ thinking: effort ?? "adaptive" });
        /** The reply is done and the query is being closed: the rest of the stream is ignored. */
        let closing = false;
        // The reply is done, but Claude Code keeps the query open while
        // anything it started in the background still runs, and wakes the
        // model each time one ends: a server left running held the turn
        // open for up to its two-hour limit. The turn ends with the reply:
        // closing the query ends the CLI, which stops its background tasks
        // as it exits. The stream ends once it has, so the loop below goes on
        // until then.
        const finish = () => {
          stopListening();
          turnInput.end();
          if (closing || (!background.length && !turnInput.unanswered)) return;
          closing = true;
          if (background.length) {
            const names = background.map((t) => JSON.stringify(t.description)).join(", ");
            context.log(
              `[claude] The reply is done; stopping ${background.length} background task(s)` +
                ` still running: ${names}.`
            );
          }
          run?.close();
        };
        for await (const message of run) {
          // Nothing produced after a stop is reported.
          if (signal.aborted) break;
          if (closing) continue;
          handle(message);
          if (message.type !== "result") continue;
          clearTimeout(givingUp);
          if (message.subtype !== "success" || message.is_error) {
            // The reply was done, and only the answer to a later message failed
            // before it began: that message starts a run of its own.
            if (answer && turnInput.unanswered) {
              result = answer;
              apiError = undefined;
            }
            finish();
            continue;
          }
          readMessages();
          answer = message;
          // Claude Code goes on with a message it hasn't taken up yet, and
          // tells the model about a command that ends.
          if (turnInput.waiting) continue;
          const running = background.filter((task) => moved.has(task.task_id));
          if (!running.length) {
            finish();
            continue;
          }
          progress({ step: running.length === 1 ? "Waiting for a command" : "Waiting for commands" });
          givingUp = setTimeout(finish, MOVED_COMMANDS_TIMEOUT_MS);
        }
      } catch (err) {
        failure = err;
      } finally {
        clearTimeout(givingUp);
        stopListening();
        turnInput.end();
      }
      if (signal.aborted) break;

      // The host has no OS sandbox (bubblewrap missing on Linux, not set up
      // on Windows). Claude Code reports that as an error result, or on
      // stderr before exiting. Shell commands must never run unsandboxed, so
      // start the turn again without them, as long as nothing has reached
      // the user yet.
      // `handle` sets these while the stream runs, which TypeScript can't see.
      const finished = result as SDKResultMessage | undefined;
      const startFailed = failure !== undefined || finished?.subtype !== "success";
      const noSandbox =
        (sandboxMissing as boolean) ||
        (startFailed &&
          looksLikeMissingSandbox(
            `${stderrTail}\n${failure === undefined ? "" : errorMessage(failure)}`
          ));
      if (attempt.guarded && !attempt.noShell && !replied && noSandbox) {
        context.log("[claude] The OS sandbox is unavailable here; retrying without shell tools.");
        run?.close();
        attempt = { ...attempt, noShell: true };
        continue;
      }
      // The saved session couldn't be continued (the SDK couldn't rebuild it,
      // or Claude Code refused it) before any model request: start a new
      // session with the text history. A model error (an API error message)
      // is the run's, not the transcript's.
      if (store?.resumed && !replied && apiError === undefined && startFailed) {
        const reason =
          failure !== undefined
            ? errorMessage(failure)
            : finished && finished.subtype !== "success"
              ? finished.errors.join(" ")
              : "no result";
        context.log(`[claude] Couldn't continue the saved session (${reason}); starting a new one.`);
        run?.close();
        attempt = { ...attempt, fresh: true };
        continue;
      }
      if (failure !== undefined) return { status: "failed", error: errorMessage(failure) };
      break;
    }
  } catch (err) {
    if (!signal.aborted) return { status: "failed", error: errorMessage(err) };
  } finally {
    signal.removeEventListener("abort", onAbort);
    run?.close();
    const writeError = await store?.flush();
    // A stopped run ends before its result, but what it used was saved.
    if (!result && store?.usage) reportUsage(store.usage);
    if (writeError) context.log(`[claude] Writing the transcript failed: ${errorMessage(writeError)}`);
    // The transcript has the session; Claude Code's own copy must not pile up
    // in a host's ~/.claude.
    for (const session of started) {
      await deleteSession(session.id, { dir: session.cwd }).catch(() => {});
    }
    // The CLI may still be exiting and holding files open (Windows), hence the retries.
    if (claudeTmp) {
      await rm(claudeTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }

  if (signal.aborted) return { status: "aborted" };
  return outcomeOf(result, apiError);
}

/** `counts` with what an API message says it used; a later event has only the numbers that changed. */
function withUsage(
  counts: TokenCounts,
  usage: {
    input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    output_tokens?: number | null;
  }
): TokenCounts {
  return {
    input: usage.input_tokens ?? counts.input,
    cacheRead: usage.cache_read_input_tokens ?? counts.cacheRead,
    cacheWrite: usage.cache_creation_input_tokens ?? counts.cacheWrite,
    output: usage.output_tokens ?? counts.output,
  };
}

function outcomeOf(result: SDKResultMessage | undefined, apiError?: string): AgentOutcome {
  if (!result) {
    return { status: "failed", error: apiError ?? "The agent stopped without finishing." };
  }
  if (result.subtype === "success") {
    return result.is_error
      ? { status: "failed", error: apiError ?? (result.result || "The model request failed.") }
      : { status: "completed" };
  }
  switch (result.subtype) {
    case "error_max_budget_usd":
      return { status: "failed", error: "Stopped: the run's budget is used up." };
    default:
      return {
        status: "failed",
        error: apiError ?? (result.errors.join("\n") || "The agent failed."),
      };
  }
}

function describeApiError(kind: string, text: string) {
  if (kind === "authentication_failed") {
    return "Claude Code could not authenticate with Anthropic. Add an OAuth token or API key in Settings → Model secrets.";
  }
  return text || `The model request failed (${kind}).`;
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value };
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: { type?: string; text?: string }) =>
      block.type === "text" ? (block.text ?? "") : `[${block.type ?? "content"}]`
    )
    .join("\n");
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
