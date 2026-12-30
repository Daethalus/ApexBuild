// Apex agent built on the OpenAI Codex SDK. Runs one chat turn with
// `Codex.startThread()` / `runStreamed()` and translates the thread's event
// stream into the reply: streamed reasoning and text, and the tool calls made
// along the way (shell commands, patches, web searches, MCP tools).
//
// The SDK embeds the Codex agent harness the way the Claude Agent SDK embeds
// Claude Code: it starts the Codex binary that ships with `@openai/codex` and
// speaks its JSONL event protocol. The runner never calls `codex` itself.
import {
  Codex,
  type ModelReasoningEffort,
  type ThreadEvent,
  type ThreadItem,
  type ThreadOptions,
  type Usage,
} from "@openai/codex-sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  Agent,
  AgentContext,
  AgentOutcome,
  AgentRequest,
  CompletionContext,
  CompletionRequest,
  RequestEndpoint,
} from "@apex/agent";
import { buildPrompt, buildResumePrompt } from "@apex/agent/history";

import {
  codexBinary,
  codexInstalled,
  codexPath,
  DEFAULT_EFFORT,
  levelsFor,
  listModels,
  selectProvider,
  type ProviderChoice,
} from "./catalog.ts";
import { turnStats, usageSince } from "./cost.ts";
import {
  codexEnv,
  createCodexHome,
  keepRefreshedSignIn,
  removeCodexHome,
  watchAuth,
  type CodexHome,
} from "./home.ts";
import { PROFILE, sandboxProblem, unsupportedPlatform } from "./guarded.ts";
import {
  readTranscript,
  restoreSession,
  RolloutReader,
  rolloutUsage,
  TranscriptWriter,
} from "./transcript.ts";

/** The reasoning levels Codex accepts, for a model whose catalog isn't known here. */
const KNOWN_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

/** The throwaway working directory a one-shot completion (a title) runs in. */
const ONCE_WORKDIR_PREFIX = "apex-codex-once-";

export { chatGptSignIn, openAiKey } from "./home.ts";

export function createAgent(): Agent {
  return { confinements: ["sandbox", "workdir"], listModels, run: runTurn, complete };
}

/** The provider of a run's model: the endpoint it came with, else the one the catalog has it at. */
async function providerFor({ endpoint, model }: Pick<AgentRequest, "endpoint" | "model">): Promise<ProviderChoice | undefined> {
  if (!endpoint) return selectProvider(model.id);
  const { contextWindow } = endpoint;
  return { id: "openai-compatible", ...(contextWindow !== undefined && { context: contextWindow }) };
}

/** The model's id at its provider. */
const modelId = ({ endpoint, model }: Pick<AgentRequest, "endpoint" | "model">) => endpoint?.model ?? model.id;

/** What a run needs from the model catalog and the auth mode. */
type Plan = {
  provider: ProviderChoice;
  /** The reasoning level to run at, when the model accepts one. */
  effort?: ModelReasoningEffort;
};

/** Resolve the run's provider and effort, or explain why it can't run. */
async function planFor(request: AgentRequest, context: Pick<AgentContext, "log">): Promise<Plan | string> {
  const provider = await providerFor(request);
  if (!provider) {
    return `No ${request.model.name} credentials on this worker. Add an OpenAI key or a ChatGPT sign-in (or an OpenCode Go key) in Settings → Model secrets.`;
  }
  const levels = await levelsFor(request.model.id, provider);
  let effort: string | undefined;
  if (request.thinking !== undefined) {
    // A Go model's catalog may not have been read yet in this runner; its
    // saved level was valid when it was chosen, so pass a level Codex knows.
    effort =
      levels.includes(request.thinking) || (levels.length === 0 && KNOWN_EFFORTS.has(request.thinking))
        ? request.thinking
        : undefined;
    if (!effort) {
      context.log(
        `[codex] ${request.model.name} has no "${request.thinking}" reasoning level; using the default.`
      );
    }
  }
  if (effort === undefined && !request.thinking && levels.length) {
    effort = levels.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : levels[0];
  }
  return {
    provider,
    ...(effort !== undefined && { effort: effort as ModelReasoningEffort }),
  };
}

function threadOptions(request: AgentRequest, plan: Plan, workdir: string): ThreadOptions {
  return {
    model: modelId(request),
    // A guarded run's sandbox is the permission profile in its config.toml,
    // which Codex ignores when it is given a mode.
    ...(request.confinement === "sandbox" && { sandboxMode: "danger-full-access" as const }),
    workingDirectory: workdir,
    skipGitRepoCheck: true,
    approvalPolicy: "never",
    modelReasoningEffort: plan.effort,
    webSearchMode: plan.provider.id === "openai" ? "live" : "disabled",
  };
}

/** The Codex client for a run: this CODEX_HOME, and the API key when there is one. */
function codexFor(home: CodexHome, plan: Plan): Codex {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const file = codexPath();
  return new Codex({
    ...(file && { codexPathOverride: file }),
    env: codexEnv(home, plan.provider.id),
    // On the command line too: a resumed thread keeps the permissions it was
    // saved with (another run's paths, or none at all) unless they are given there.
    ...(home.guard && { config: { default_permissions: PROFILE } }),
    // `CODEX_API_KEY` wins over auth.json, so a run with a sign-in gets none.
    ...(plan.provider.id === "openai" && apiKey && !home.signIn ? { apiKey } : {}),
  });
}

async function runTurn(request: AgentRequest, context: AgentContext): Promise<AgentOutcome> {
  const { reply, progress, signal, log } = context;
  if (signal.aborted) return { status: "aborted" };
  if (!codexInstalled()) {
    return { status: "failed", error: "Codex isn't installed in this runner." };
  }

  // Anything but the full confinement "sandbox" is guarded, or refused.
  const guarded = request.confinement !== "sandbox";
  const unsupported = guarded && unsupportedPlatform();
  const refused = (error: string): AgentOutcome => ({
    status: "failed",
    error: request.guardedAdvice ? `${error} ${request.guardedAdvice}` : error,
  });
  if (unsupported) return refused(unsupported);

  const plan = await planFor(request, context);
  if (typeof plan === "string") return { status: "failed", error: plan };
  if (signal.aborted) return { status: "aborted" };

  let home: CodexHome | undefined;
  let writer: TranscriptWriter | undefined;
  /** Why the turn failed, from `turn.failed` or a thrown error. */
  let failure: string | undefined;
  /** The turn completed (`turn.completed` arrived). */
  let completed = false;
  let lastError: string | undefined;
  /** What a resumed thread had used before this run. */
  let before: Usage | undefined;
  let rollout: RolloutReader | undefined;
  let compactions = 0;
  /** How much of each item's text has been written to the reply. */
  const written = new Map<string, { text: number; reasoning: number }>();
  /** Tool calls already added, so a later update doesn't add the block again. */
  const announced = new Set<string>();

  /** The state for an item that streams text or reasoning. */
  const state = (id: string) => {
    const existing = written.get(id);
    if (existing) return existing;
    const created = { text: 0, reasoning: 0 };
    written.set(id, created);
    return created;
  };

  /** What this run used, given what its thread did. */
  const statsOf = (total: Usage) => turnStats(plan.provider.id, request.model.id, usageSince(total, before));

  /** Report what the rollout says is new, one read at a time. */
  let following = Promise.resolve();
  const followRollout = () =>
    (following = following
      .then(async () => {
        const { total, context, compactions: more } = rolloutUsage((await rollout?.read()) ?? []);
        if (!total && !context && !more) return;
        compactions += more;
        progress({
          ...(total && statsOf(total)),
          ...(context && { context }),
          ...(compactions > 0 && { compactions }),
        });
      })
      // The turn goes on without its numbers.
      .catch((err: unknown) => log("[codex]", `Couldn't read the rollout: ${errorMessage(err)}`)));

  const handle = (event: ThreadEvent) => {
    switch (event.type) {
      case "thread.started":
        return;
      case "turn.started":
        progress({ step: "Thinking" });
        return;
      case "turn.completed":
        completed = true;
        progress(statsOf(event.usage));
        return;
      case "turn.failed":
        failure = event.error.message;
        return;
      case "error":
        // Stream errors include the reconnects Codex retries itself; the turn
        // either completes or ends with a `turn.failed` that says why.
        lastError = event.message;
        log("[codex]", event.message);
        return;
      case "item.started":
      case "item.updated":
      case "item.completed":
        handleItem(event.item, event.type);
        if (event.type !== "item.updated") void followRollout();
        return;
    }
  };

  const handleItem = (item: ThreadItem, phase: "item.started" | "item.updated" | "item.completed") => {
    switch (item.type) {
      case "agent_message": {
        const itemState = state(item.id);
        if (item.text.length > itemState.text) {
          if (itemState.text === 0) reply.beginText();
          reply.text(item.text.slice(itemState.text));
          itemState.text = item.text.length;
          progress({ step: "Writing the reply" });
        }
        if (phase === "item.completed") reply.endBlock?.();
        return;
      }
      case "reasoning": {
        const itemState = state(item.id);
        if (itemState.reasoning === 0 && phase === "item.started") {
          reply.beginThinking();
          progress({ step: "Thinking" });
        }
        if (item.text.length > itemState.reasoning) {
          if (itemState.reasoning === 0) {
            reply.beginThinking();
            progress({ step: "Thinking" });
          }
          reply.thinking(item.text.slice(itemState.reasoning));
          itemState.reasoning = item.text.length;
        }
        if (phase === "item.completed") reply.endBlock?.();
        return;
      }
      case "command_execution":
        if (phase === "item.completed") {
          announceTool({ id: item.id, name: "shell", input: { command: item.command } });
          reply.toolResult(item.id, item.aggregated_output, item.status === "failed");
          progress({ step: "Reading the results" });
        } else {
          announceTool({ id: item.id, name: "shell", input: { command: item.command } });
          reply.toolStarted?.(item.id);
        }
        return;
      case "file_change": {
        const changes = item.changes.map((change) => ({
          path: change.path,
          kind: change.kind,
        }));
        announceTool({ id: item.id, name: "apply_patch", input: { changes } });
        if (phase === "item.completed") {
          const text = item.changes
            .map(
              (change) =>
                `${change.kind === "add" ? "Added" : change.kind === "delete" ? "Deleted" : "Updated"} ${change.path}`
            )
            .join("\n");
          reply.toolResult(item.id, text || "Patch applied.", item.status === "failed");
        } else {
          reply.toolStarted?.(item.id);
        }
        return;
      }
      case "mcp_tool_call": {
        const name = item.server === "apex" ? item.tool : `mcp__${item.server}__${item.tool}`;
        announceTool({ id: item.id, name, input: toRecord(item.arguments) });
        if (phase === "item.completed") {
          // Codex reports `error: null` on success, not an absent field.
          const failed = item.status === "failed";
          const text = item.error?.message ?? (failed ? "The tool call failed." : mcpResultText(item.result));
          reply.toolResult(item.id, text, failed || Boolean(item.error));
          progress({ step: "Reading the results" });
        } else {
          reply.toolStarted?.(item.id);
        }
        return;
      }
      case "web_search":
        announceTool({ id: item.id, name: "web_search", input: { query: item.query } });
        if (phase === "item.completed") {
          reply.toolResult(item.id, `Searched the web for "${item.query}".`, false);
        } else {
          reply.toolStarted?.(item.id);
        }
        return;
      case "todo_list":
        announceTool({
          id: item.id,
          name: "update_plan",
          input: { plan: item.items.map((entry) => ({ step: entry.text, status: entry.completed ? "completed" : "pending" })) },
        });
        return;
      case "error":
        // Codex reports an unknown model's missing metadata this way; it is
        // expected for Go models and not a failed call.
        if (/Model metadata for .* not found/i.test(item.message)) {
          log("[codex]", item.message);
        } else {
          lastError = item.message;
          log("[codex]", item.message);
        }
        return;
    }
  };

  // Not `toolStarted`: Codex may report a call only once it is over, and a plan
  // never gets a result.
  const announceTool = (tool: { id: string; name: string; input: Record<string, unknown> }) => {
    reply.tool({ ...tool, state: "input-available" });
    // A repeated call is an update: the writer replaces the block by id, and
    // the panel doesn't jump back to the same step.
    if (announced.has(tool.id)) return;
    announced.add(tool.id);
    progress({ step: `Running ${tool.name}` });
  };

  try {
    home = await createCodexHome({
      provider: plan.provider.id,
      ...(request.endpoint && { endpoint: request.endpoint }),
      model: modelId(request),
      instructions: [request.instructions.trim(), request.environment].filter(Boolean).join("\n\n"),
      builtinSubagents: request.builtinSubagents,
      tools: request.tools,
      signal,
      ...(request.credential && { credential: request.credential }),
      ...(guarded && { guardedWorkdir: context.workdir }),
      ...(plan.provider.context !== undefined && { contextWindow: plan.provider.context }),
    });
    if (signal.aborted) return { status: "aborted" };
    const maskRefreshed = watchAuth(home, context.maskSecret);

    if (guarded) {
      if (!home.guard) throw new Error("Codex has no confinement for this run.");
      // Codex would start without a working sandbox and only fail each command.
      const problem = await sandboxProblem(codexBinary(), home.guard, codexEnv(home, plan.provider.id), signal);
      if (signal.aborted) return { status: "aborted" };
      if (problem) return refused(problem);
    }
    // The working directory as the sandbox knows it.
    const workdir = home.guard?.workdir ?? context.workdir;

    const prompt = request.resume
      ? buildResumePrompt(request, request.resume)
      : buildPrompt(request);

    // Continue the saved thread when there is one; a transcript Codex can't
    // use starts a new thread with the text history, as if it weren't there.
    let threadId: string | undefined;
    let savedFile: string | undefined;
    if (request.resume) {
      try {
        const saved = await readTranscript(request.resume.transcript, workdir);
        const file = await restoreSession(saved, home.dir);
        threadId = saved.threadId;
        before = rolloutUsage(saved.lines).total;
        rollout = new RolloutReader(home.dir, threadId);
        await rollout.skip(file);
        savedFile = saved.sessionFile;
        log("[codex]", `Continuing thread ${threadId} (${saved.lines.length} entries).`);
      } catch (err) {
        log(
          "[codex]",
          `Can't continue the saved session (${errorMessage(err)}); starting a new one.`
        );
      }
    }

    const codex = codexFor(home, plan);
    const options = threadOptions(request, plan, workdir);
    const thread = threadId ? codex.resumeThread(threadId, options) : codex.startThread(options);
    writer = new TranscriptWriter({
      file: context.transcript,
      home: home.dir,
      cwd: workdir,
    });
    if (threadId) writer.start(threadId, savedFile);

    progress({ thinking: plan.effort ?? "default" });
    const { events } = await thread.runStreamed(prompt, { signal });
    for await (const event of events) {
      if (signal.aborted) break;
      // Before anything of this event is shown.
      maskRefreshed();
      if (event.type === "thread.started" && !threadId) {
        // A new thread: from here on the transcript follows its rollout.
        writer.start(event.thread_id);
        rollout = new RolloutReader(home.dir, event.thread_id);
      }
      handle(event);
    }
  } catch (err) {
    if (!signal.aborted) {
      // After `turn.failed` Codex exits with an error too, which only has its
      // stderr to say why.
      failure ??= errorMessage(err);
      log("[codex]", `The Codex run failed: ${failure}`);
    }
  } finally {
    await writer?.stop().catch(() => {});
    // The last response's, and all there is for a turn that was stopped or failed.
    await followRollout();
    if (home) {
      await keepRefreshedSignIn(home, context);
      await removeCodexHome(home);
    }
  }

  if (signal.aborted) return { status: "aborted" };
  if (failure) return { status: "failed", error: describeError(failure, request.endpoint) };
  if (!completed) {
    return {
      status: "failed",
      error: describeError(lastError ?? "Codex stopped before finishing its turn.", request.endpoint),
    };
  }
  return { status: "completed" };
}

/**
 * One short answer, for session titles: a one-shot thread in a throwaway
 * directory, its instructions in place of Codex's prompt. Read-only, with no
 * MCP server, web search or subagents. Codex has no output-token limit to
 * set, so `maxTokens` is left to the instructions.
 */
async function complete(request: CompletionRequest, context: CompletionContext): Promise<string> {
  const { signal, log } = context;
  if (signal.aborted) throw new Error("Aborted.");
  if (!codexInstalled()) throw new Error("Codex isn't installed in this runner.");
  const provider = await providerFor(request);
  if (!provider) throw new Error(`The worker has no credentials for ${request.model.name}.`);
  let home: CodexHome | undefined;
  const workdir = await mkdtemp(path.join(tmpdir(), ONCE_WORKDIR_PREFIX));
  const levels = await levelsFor(request.model.id, provider);
  let failure: string | undefined;
  let streamError: string | undefined;
  let completed = false;
  let text = "";
  try {
    home = await createCodexHome({
      provider: provider.id,
      ...(request.endpoint && { endpoint: request.endpoint }),
      model: modelId(request),
      instructions: request.instructions,
      builtinSubagents: false,
      once: true,
      ...(request.credential && { credential: request.credential }),
      ...(provider.context !== undefined && { contextWindow: provider.context }),
    });
    const codex = codexFor(home, { provider });
    const thread = codex.startThread({
      model: modelId(request),
      sandboxMode: "read-only",
      workingDirectory: workdir,
      skipGitRepoCheck: true,
      approvalPolicy: "never",
      ...(levels.includes("low") && { modelReasoningEffort: "low" as const }),
      webSearchMode: "disabled",
    });
    const { events } = await thread.runStreamed(request.prompt, { signal });
    for await (const event of events) {
      if (signal.aborted) break;
      if (event.type === "item.completed" && event.item.type === "agent_message") {
        text = event.item.text;
      } else if (event.type === "turn.completed") {
        completed = true;
      } else if (event.type === "turn.failed") {
        failure = event.error.message;
      } else if (event.type === "error") {
        streamError ??= event.message;
      }
    }
  } catch (err) {
    // As in a run: the exit says less than the failure before it.
    if (!signal.aborted) failure ??= errorMessage(err);
  } finally {
    if (home) {
      await keepRefreshedSignIn(home, context);
      await removeCodexHome(home);
    }
    await rm(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
  if (signal.aborted) throw new Error("Aborted.");
  if (failure) throw new Error(describeError(failure, request.endpoint));
  if (!completed) throw new Error(describeError(streamError ?? "Codex stopped before answering.", request.endpoint));
  const answer = text.trim();
  if (!answer) throw new Error("Codex gave no answer.");
  return answer;
}

type McpResult = Extract<ThreadItem, { type: "mcp_tool_call" }>["result"];

/** The text of an MCP tool result, for the reply's tool block. */
function mcpResultText(value: McpResult): string {
  if (!value) return "";
  if (Array.isArray(value.content)) {
    return value.content
      .map((block) => {
        const item = block as { type?: string; text?: string; uri?: string; name?: string };
        if (item.type === "text") return item.text ?? "";
        if (item.type === "image") return "[image]";
        if (item.type === "resource_link") return item.name ?? item.uri ?? "[link]";
        return `[${item.type ?? "content"}]`;
      })
      .join("\n");
  }
  if (value.structured_content !== undefined) return JSON.stringify(value.structured_content);
  return "";
}

/** A missing or rejected credential points at the settings page. */
export function describeError(message: string, endpoint?: RequestEndpoint): string {
  const first = message.split("\n")[0].trim().replace(/\.$/, "");
  if (endpoint) {
    if (/\b40[13]\b|unauthorized|forbidden|api key/i.test(message)) {
      return `${first}. Check the key for ${endpoint.baseUrl} in Settings → Model secrets.`;
    }
    if (/\b40[45]\b/.test(message)) {
      return `${first}. Either ${endpoint.baseUrl} has no model "${endpoint.model}", or it doesn't speak the Responses API, which Codex needs. In that case choose Chat Completions for it in Settings → Model secrets and run its models with Pi.`;
    }
  }
  if (/not logged in|run [`']?codex login|missing.*api key|no api key|401 unauthorized|invalid api key|could not be refreshed|log in again/i.test(message)) {
    return `${first}. Add the OpenAI API key or a ChatGPT sign-in in Settings → Model secrets.`;
  }
  if (/EntitlementError|subscription required|no active Go subscription/i.test(message)) {
    return `${first}. That OpenCode key's workspace has no Go subscription; check it in Settings → Model secrets.`;
  }
  if (/429|rate limit|too many requests|quota|usage limit/i.test(message)) {
    return `${first}. The provider is rate limiting or out of quota; try again later or switch models.`;
  }
  return message;
}

function toRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
