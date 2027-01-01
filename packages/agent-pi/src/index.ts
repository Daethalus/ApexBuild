// Apex agent built on the Pi coding agent SDK. Runs one chat turn with
// `createAgentSession()` and translates its event stream into the reply:
// streamed reasoning and text, and the tool calls made along the way.
import {
  createAgentSession,
  createBashToolDefinition,
  createPowerShellToolDefinition,
  DefaultResourceLoader,
  defineTool,
  type ModelRuntime,
  SettingsManager,
  type ToolDefinition,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";

import type {
  Agent,
  AgentContext,
  AgentOutcome,
  AgentProgress,
  AgentRequest,
  AgentTool,
  CompletionContext,
  CompletionRequest,
  SteeredText,
} from "@apex/agent";
// A new session gets the earlier turns as text with its prompt; a resumed one
// only what its transcript hasn't seen.
import { withoutModelCredentials } from "@apex/agent/credentials";
import { buildPrompt, buildResumePrompt } from "@apex/agent/history";
import type { RuntimeModel } from "@apex/protocol/agents";
import { addTokens, NO_TOKENS, type TokenCounts, tokensSince, totalTokens } from "@apex/protocol/sessions";

import { endpointModel } from "./endpoint.ts";
import { GUARDED_TOOL_NAMES, guardedToolDefinitions } from "./guard.ts";
import { createModelRuntime } from "./model-runtime.ts";
import {
  formatDelay,
  isRateLimit,
  outlastsRetries,
  pacedRetries,
  requestedDelay,
  RETRY_SETTINGS,
  retryDelay,
  retryStep,
} from "./retry.ts";
import { openSession } from "./transcript.ts";
import { WEB_TOOL_NAMES, webTools } from "./web.ts";

/**
 * Every built-in Pi tool. All of them are offered in a sandbox and to an agent
 * with full access; guarded mode keeps only the file tools (confined) and
 * leaves the shell out, because Pi has no OS sandbox to run it in. PowerShell
 * is only offered on Windows, the one platform where it is sure to be installed.
 */
const BUILTIN_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  ...(process.platform === "win32" ? ["powershell"] : []),
];
/** Pi's thinking levels; medium is a good default for chat replies. */
const THINKING_LEVEL: ThinkingLevel = "medium";

/**
 * Providers whose environment key belongs to another provider in this app.
 * Pi reads `OPENCODE_API_KEY` for OpenCode Zen (`opencode`, billed to
 * pay-as-you-go credits) as well as OpenCode Go (`opencode-go`, the
 * subscription), but model secrets and the runner's environment give it as the
 * OpenCode Go key. Counted for Zen, it offers models Go doesn't serve (Claude,
 * GPT), and Zen, first in Pi's catalog, takes the models both have: every
 * request then fails for lack of Zen credits. A Pi login to Zen still counts.
 */
const KEY_NOT_THEIRS = new Set(["opencode"]);

type AvailableModel = ReturnType<ModelRuntime["getAvailableSnapshot"]>[number];

/** Pi's available models, without those offered only through a key that isn't theirs. */
function usableModels(modelRuntime: ModelRuntime, models: readonly AvailableModel[]) {
  return models.filter(
    (model) =>
      !KEY_NOT_THEIRS.has(model.provider) ||
      modelRuntime.getProviderAuthStatus(model.provider).source !== "environment"
  );
}

/**
 * The agent's configured level when the model supports it, otherwise the
 * default (which the session clamps to what the model accepts).
 */
function thinkingLevelFor(
  model: Parameters<typeof getSupportedThinkingLevels>[0],
  requested: string | undefined,
  log: AgentContext["log"]
) {
  if (requested === undefined) return THINKING_LEVEL;
  const level = getSupportedThinkingLevels(model).find((supported) => supported === requested);
  if (!level) log("[pi]", `${model.id} has no "${requested}" thinking level; using the default.`);
  return level ?? THINKING_LEVEL;
}

/** A platform tool's label, which Pi shows next to the call: `list_tasks` → "List tasks". */
const labelFor = (name: string) =>
  name.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase());

function systemPrompt(request: AgentRequest) {
  return [request.instructions.trim(), request.environment].filter(Boolean).join("\n\n");
}

export { openCodeGoKey } from "./model-runtime.ts";

export type PiAgentOptions = {
  /**
   * The wait before retry `attempt` of a failed model request, given the wait
   * the provider asked for, if any (tests shorten it).
   */
  retryDelay?: (attempt: number, requestedMs?: number) => number;
};

export function createAgent(options: PiAgentOptions = {}): Agent {
  return {
    confinements: ["sandbox", "workdir"],
    listModels,
    run: (request, context) => runTurn(request, context, options),
    complete,
  };
}

/** One tool-less answer from the run's model. No `reasoning` level: thinking stays off. */
async function complete(request: CompletionRequest, context: CompletionContext): Promise<string> {
  const modelRuntime = await createModelRuntime();
  const model = await modelFor(modelRuntime, request);
  if (!model) throw new Error(`The worker doesn't know the model "${request.model.id}".`);
  const answer = await modelRuntime.completeSimple(
    model,
    {
      systemPrompt: request.instructions,
      messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
    },
    {
      signal: context.signal,
      maxTokens: request.maxTokens,
      // Some gateways (OpenCode's) refuse requests without a session id.
      sessionId: crypto.randomUUID(),
      // No session here to retry the request: only Pi's HTTP-level retries,
      // which wait out a short `retry-after`.
      ...RETRY_SETTINGS.provider,
    }
  );
  if (answer.stopReason === "error" || answer.stopReason === "aborted") {
    throw new Error(describeError(answer.errorMessage ?? `The request ended (${answer.stopReason}).`));
  }
  return answer.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

/**
 * The models this worker's Pi setup can reach: every configured provider's
 * available chat models, de-duplicated by id (models known to several
 * providers run with the same id).
 */
async function listModels(): Promise<RuntimeModel[]> {
  // Same isolated catalog as a run: no host `models.json`, credentials from
  // the environment or a local Pi login outside a sandbox, and pi.dev's
  // newer catalogs.
  const modelRuntime = await createModelRuntime();
  const available = usableModels(modelRuntime, await modelRuntime.getAvailable());
  const byId = new Map<string, RuntimeModel>();
  for (const model of available) {
    // Match selectModel’s preference for Anthropic on shared ids.
    if (byId.has(model.id) && model.provider !== "anthropic") continue;
    byId.set(model.id, {
      id: model.id,
      name: model.name,
      provider: model.provider,
      thinking: {
        kind: "thinking",
        levels: getSupportedThinkingLevels(model),
        defaultLevel: clampThinkingLevel(model, THINKING_LEVEL),
      },
    });
  }
  return [...byId.values()];
}

async function runTurn(
  request: AgentRequest,
  context: AgentContext,
  options: PiAgentOptions
): Promise<AgentOutcome> {
  const { reply, progress, signal, log } = context;
  if (signal.aborted) return { status: "aborted" };

  let session: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopListening: (() => void) | undefined;
  /** Providers that don't stream still need their final text and thinking reported. */
  let streamedText = false;
  let streamedThinking = false;
  /** Tool calls already given their final input by `toolcall_end`. */
  const announcedTools = new Set<string>();
  let tokens = NO_TOKENS;
  let costUsd = 0;
  /** What an endpoint of the user's charges isn't known. */
  const priced = !request.endpoint;
  /** What a continued session had used before this run; its statistics include it. */
  let before = { tokens: NO_TOKENS, costUsd: 0 };
  let compactions = 0;
  let lastStop: string | undefined;
  let lastError: string | undefined;
  /** The run's prompt is in the session: what the user sends meanwhile goes after it. */
  let prompted = false;
  /** What the user sent that isn't with Pi yet, then what Pi has queued, then what the model gets with its next request. */
  const unsent: SteeredText[] = [];
  const queued: SteeredText[] = [];
  let taken: string[] = [];
  /** The model finished its reply to everything it has read. */
  let answered = false;
  /** Jitters Pi's retry waits; set once the session's settings exist. */
  let retries: ReturnType<typeof pacedRetries> | undefined;

  // `abort()` ends the run and waits for it; `dispose()` is the fallback if it
  // doesn't settle. Pi aborts in-flight tool calls too, so the web tools' fetch
  // requests are cancelled with the run.
  const onAbort = () => {
    void session?.abort().catch(() => {});
    setTimeout(() => session?.dispose(), 2_000).unref();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const contextUse = (used: number | undefined): Pick<AgentProgress, "context"> => {
    const window = session?.model?.contextWindow;
    return used ? { context: { tokens: used, ...(window && { window }) } } : {};
  };

  /**
   * Give Pi what the user sent. It adds the messages once the tool calls under
   * way have ended, or goes on with them when the model has finished.
   */
  const steer = () => {
    if (!session || !prompted) return;
    for (const message of unsent.splice(0)) {
      queued.push(message);
      session.steer(message.text).catch((err) => {
        queued.splice(queued.indexOf(message), 1);
        log("[pi]", `Could not give the agent a message: ${errorMessage(err)}`);
      });
    }
  };

  /** The model answers what the last request had. */
  const readMessages = () => {
    if (!taken.length) return;
    answered = false;
    for (const id of taken) reply.userMessageRead?.(id);
    taken = [];
  };

  const handle = (event: AgentSessionEvent) => {
    switch (event.type) {
      case "message_start":
        if (event.message.role === "assistant") {
          streamedText = false;
          streamedThinking = false;
        } else if (event.message.role === "user") {
          if (queued.length && textOf(event.message.content) === queued[0].text) taken.push(queued.shift()!.id);
          prompted = true;
          steer();
        }
        return;

      case "message_update": {
        if (event.message.role !== "assistant") return;
        readMessages();
        const stream = event.assistantMessageEvent;
        switch (stream.type) {
          case "thinking_start":
            reply.beginThinking();
            progress({ step: "Thinking" });
            return;
          case "thinking_delta":
            reply.thinking(stream.delta);
            streamedThinking = true;
            return;
          case "text_start":
            reply.beginText();
            progress({ step: "Writing the reply" });
            return;
          case "text_delta":
            reply.text(stream.delta);
            streamedText = true;
            return;
          case "text_end":
          case "thinking_end":
            reply.endBlock?.();
            return;
          case "toolcall_start": {
            const block = stream.partial.content[stream.contentIndex];
            if (block?.type === "toolCall") {
              reply.tool({ id: block.id, name: block.name, state: "input-streaming", input: {} });
              progress({ step: `Running ${block.name}` });
            }
            return;
          }
          case "toolcall_end":
            announcedTools.add(stream.toolCall.id);
            reply.tool({
              id: stream.toolCall.id,
              name: stream.toolCall.name,
              state: "input-available",
              input: toRecord(stream.toolCall.arguments),
            });
            return;
        }
        return;
      }

      case "message_end": {
        if (event.message.role !== "assistant") return;
        const message = event.message;
        if (message.stopReason !== "error" && message.stopReason !== "aborted") readMessages();
        if (message.stopReason === "stop") answered = true;
        for (const block of message.content) {
          if (block.type === "text" && !streamedText) {
            reply.beginText();
            reply.text(block.text);
          } else if (block.type === "thinking" && !streamedThinking && block.thinking) {
            reply.beginThinking();
            reply.thinking(block.thinking);
          }
        }
        // Also for a stream that broke off before its block's end.
        reply.endBlock?.();
        tokens = addTokens(tokens, countsOf(message.usage));
        costUsd += message.usage.cost.total;
        progress({
          tokens,
          ...(priced && { costUsd }),
          // A failed request says nothing about the context.
          ...(message.stopReason !== "error" &&
            message.stopReason !== "aborted" &&
            contextUse(totalTokens(countsOf(message.usage)))),
        });
        lastStop = message.stopReason;
        lastError =
          message.stopReason === "error"
            ? message.errorMessage || "The model request failed."
            : undefined;
        // Pi decides on a retry right after this; it waits what this sets.
        if (message.stopReason === "error") retries?.failed(message.errorMessage);
        return;
      }

      case "tool_execution_start":
        // Streaming providers already reported the call with its final input.
        if (!announcedTools.has(event.toolCallId)) {
          reply.tool({
            id: event.toolCallId,
            name: event.toolName,
            state: "input-available",
            input: toRecord(event.args),
          });
        }
        reply.toolStarted?.(event.toolCallId);
        progress({ step: `Running ${event.toolName}` });
        return;

      case "tool_execution_end":
        reply.toolResult(event.toolCallId, toolResultText(event.result), event.isError);
        progress({ step: "Reading the results" });
        return;

      case "compaction_start":
        progress({ step: "Summarizing the conversation" });
        return;

      case "compaction_end":
        if (!event.result) return;
        // The size is an estimate until the next response.
        progress({ compactions: ++compactions, ...contextUse(event.result.estimatedTokensAfter) });
        return;

      case "auto_retry_start":
        retries?.scheduled(event.attempt);
        progress({ step: retryStep(event) });
        log(
          "[pi]",
          `Retrying (${event.attempt}/${event.maxAttempts}) in ${event.delayMs} ms: ${event.errorMessage}`
        );
        return;

      case "auto_retry_end":
        retries?.ended();
        if (!event.success) log("[pi]", event.finalError ?? "The retry failed.");
        return;
    }
  };

  try {
    // Pi's catalog with pi.dev's newer one (`./model-runtime.ts`), no host
    // `models.json`. Credentials come from the environment (the workspace's
    // model secrets, or the runner's own), or from a local pi login outside a
    // sandbox.
    const modelRuntime = await createModelRuntime();
    const model = await modelFor(modelRuntime, request);
    if (!model) {
      return {
        status: "failed",
        error: `The worker doesn't know the model "${request.model.name}" (${request.model.id}).`,
      };
    }
    if (request.endpoint) {
      log("[pi]", `Using ${model.id} at ${request.endpoint.baseUrl}.`);
    } else if (model.provider !== "anthropic") {
      log("[pi]", `Anthropic is not configured; using ${model.provider}/${model.id}.`);
    }
    if (signal.aborted) return { status: "aborted" };

    // Settings in memory, with no resources from the host. The system prompt
    // is fully owned by the configured agent.
    const settingsManager = SettingsManager.inMemory({
      // The session carries over to the next run (the transcript), so it
      // grows past one reply: compact it near the model's context window.
      compaction: { enabled: true },
      // Wait out rate limits instead of failing the run at the first 429.
      retry: RETRY_SETTINGS,
      // What the user sends while the agent works is read together.
      steeringMode: "all",
    });
    // Runs share the provider key, so a throttle hits them together: jitter
    // each wait so they don't all retry at the same moment.
    retries = pacedRetries(settingsManager, options.retryDelay ?? retryDelay);
    const resourceLoader = new DefaultResourceLoader({
      cwd: context.workdir,
      agentDir: context.workdir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: systemPrompt(request),
      // Keep host APPEND_SYSTEM.md files out of the prompt.
      appendSystemPromptOverride: () => [],
    });
    await resourceLoader.reload();
    if (signal.aborted) return { status: "aborted" };

    // Guarded mode (isolation `none`) keeps only confined file tools: no
    // shell, and fetches reach public addresses only.
    const guarded = request.confinement === "workdir";
    const builtinTools = guarded ? GUARDED_TOOL_NAMES : BUILTIN_TOOLS;
    // The saved session when there is one, written on to the run's transcript.
    const { sessionManager, resumed } = await openSession(request, context);
    if (signal.aborted) return { status: "aborted" };
    const created = await createAgentSession({
      cwd: context.workdir,
      agentDir: context.workdir,
      modelRuntime,
      model,
      thinkingLevel: thinkingLevelFor(model, request.thinking, log),
      // The built-in tools (all of them, or the confined ones), the runtime's
      // own web tools, and the backend's platform tools.
      tools: [...builtinTools, ...WEB_TOOL_NAMES, ...request.tools.map((t) => t.name)],
      customTools: [
        ...(guarded ? guardedToolDefinitions(context.workdir) : shellTools(context.workdir)),
        ...webTools({ publicOnly: guarded }),
        ...platformTools(request.tools, signal),
      ],
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    session = created.session;
    before = usageOf(session);
    // The session clamps the configured level to the model's catalog. A model at
    // an endpoint that wasn't given one thinks as much as it does by default.
    progress({ thinking: request.endpoint && !model.reasoning ? "default" : session.thinkingLevel });
    if (created.modelFallbackMessage) log("[pi]", created.modelFallbackMessage);
    for (const error of created.extensionsResult.errors) {
      log("[pi]", `${error.path}: ${error.error}`);
    }

    unsubscribe = session.subscribe((event) => {
      // Nothing produced after a stop is reported.
      if (signal.aborted) return;
      handle(event);
    });

    stopListening = context.steering?.listen((message) => {
      unsent.push(message);
      steer();
    });

    if (signal.aborted) onAbort();
    const prompt =
      resumed && request.resume ? buildResumePrompt(request, request.resume) : buildPrompt(request);
    // The prompt is user text: no slash commands, skills or prompt templates.
    await session.prompt(prompt, { expandPromptTemplates: false });
  } catch (err) {
    if (!signal.aborted) lastError = errorMessage(err);
  } finally {
    signal.removeEventListener("abort", onAbort);
    stopListening?.();
    unsubscribe?.();
    if (session) {
      try {
        // After a stop too: what was used until then still counts.
        const total = usageOf(session);
        progress({
          tokens: tokensSince(total.tokens, before.tokens),
          ...(priced && { costUsd: Math.max(0, total.costUsd - before.costUsd) }),
        });
      } catch (err) {
        log("[pi]", `Could not read session statistics: ${errorMessage(err)}`);
      }
      session.dispose();
    }
  }

  if (signal.aborted) return { status: "aborted" };
  // The reply was done, and only the answer to a later message failed before it
  // began: that message starts a run of its own.
  if (answered && taken.length) return { status: "completed" };
  if (lastError) return { status: "failed", error: describeError(lastError) };
  if (lastStop === "aborted") return { status: "failed", error: "The agent was stopped." };
  if (lastStop === "length") {
    return {
      status: "failed",
      error: "The reply was cut off: the model reached its output token limit.",
    };
  }
  return { status: "completed" };
}

/** The model of a run: at the endpoint it came with, else in Pi's catalog. */
const modelFor = async (modelRuntime: ModelRuntime, { endpoint, model, thinking }: Pick<AgentRequest, "endpoint" | "model" | "thinking">) =>
  endpoint ? endpointModel(modelRuntime, endpoint, thinking) : selectModel(modelRuntime, model.id);

/** What a session used since it began, in this run and the ones it continues. */
function usageOf(session: AgentSession) {
  const stats = session.getSessionStats();
  return { tokens: countsOf(stats.tokens), costUsd: stats.cost };
}

const countsOf = ({ input, cacheRead, cacheWrite, output }: TokenCounts): TokenCounts => ({
  input,
  cacheRead,
  cacheWrite,
  output,
});

/**
 * The catalog model to run with. Anthropic is preferred; a local Pi login for
 * another provider that offers the same model id is the fallback. Without
 * either, the Anthropic entry still lets `prompt()` report the missing auth.
 */
export function selectModel(modelRuntime: ModelRuntime, id: string) {
  const available = usableModels(modelRuntime, modelRuntime.getAvailableSnapshot());
  return (
    available.find((model) => model.provider === "anthropic" && model.id === id) ??
    available.find((model) => model.id === id) ??
    modelRuntime.getModel("anthropic", id)
  );
}

/**
 * A missing or rejected key points at the settings page. Pi's own guidance
 * after the first line is about `pi /login`, which doesn't apply here. A rate
 * limit that outlasted the retries gets a hint that waiting was tried, so the
 * run's duration does not look like a hang; one the provider said would last
 * longer than every retry is reported as the quota it likely is.
 */
function describeError(message: string) {
  if (outlastsRetries(message)) {
    const wait = formatDelay(requestedDelay(message) ?? 0);
    return `The provider asked to wait ${wait} before the next request, longer than a rate limit lasts: likely a usage limit or quota. Try again later or switch models. (${message.split("\n")[0].trim()})`;
  }
  if (isRateLimit(message)) {
    const first = message.split("\n")[0].trim().replace(/\.$/, "");
    return `${first}. The provider kept rate limiting requests after several retries; try again later or switch models.`;
  }
  if (/api[ _-]?key/i.test(message)) {
    const first = message.split("\n")[0].trim().replace(/\.$/, "");
    return `${first}. Add the provider's key in Settings → Model secrets.`;
  }
  return message;
}

/**
 * What Pi's shell tools start commands with: everything but the model
 * credentials. Pi runs in the runner's process, so nothing else keeps them
 * apart.
 */
export const shellToolOptions = {
  spawnHook: (spawn: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => ({
    ...spawn,
    env: withoutModelCredentials(spawn.env),
  }),
};

/** Pi's own shell tools, in place of the built-in ones with the same names. */
function shellTools(workdir: string): ToolDefinition<any, any, any>[] {
  return [
    createBashToolDefinition(workdir, shellToolOptions),
    ...(process.platform === "win32" ? [createPowerShellToolDefinition(workdir, shellToolOptions)] : []),
  ];
}

/** The backend's platform tools as Pi custom tools. */
function platformTools(tools: AgentTool[], signal: AbortSignal) {
  return tools.map((t) =>
    defineTool({
      name: t.name,
      label: labelFor(t.name),
      description: t.description,
      parameters: Type.Unsafe<Record<string, unknown>>(t.inputSchema),
      async execute(_toolCallId, params, toolSignal) {
        const r = await t.execute(params, toolSignal ?? signal);
        // Pi reports a thrown error as a failed tool call, like the web tools.
        if (r.isError) throw new Error(r.text);
        return { content: [{ type: "text" as const, text: r.text }], details: {} };
      },
    })
  );
}

/** The text of a user message in Pi's session. */
function textOf(content: string | { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

function toolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return JSON.stringify(result) ?? "";
  return content
    .map((block: { type?: string; text?: string }) => {
      if (block.type === "text") return block.text ?? "";
      if (block.type === "image") return "[image]";
      return `[${block.type ?? "content"}]`;
    })
    .join("\n");
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value };
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
