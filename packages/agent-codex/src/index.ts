// Apex agent built on OpenAI Codex. Runs one chat turn on a thread of Codex's
// app-server (`./app-server.ts`) and translates what it reports into the
// reply: streamed reasoning and text, and the tool calls made along the way
// (shell commands, patches, web searches, MCP tools).
//
// The Codex binary is the one that comes with the OpenAI Codex SDK. The SDK
// itself only runs a turn from start to end, so it writes the session titles
// here, and a reply goes through the app-server, which takes what the user
// sends while the turn goes on.
import { Codex, type ModelReasoningEffort, type Usage } from "@openai/codex-sdk";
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
  SteeredText,
} from "@apex/agent";
import { buildPrompt, buildResumePrompt } from "@apex/agent/history";

import {
  AppServer,
  type Notification,
  type Notifications,
  textInput,
  type ThreadItem,
  type ThreadParams,
  type TurnError,
} from "./app-server.ts";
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
  openAiKey,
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

/** How long a stopped turn gets to end its commands before Codex is closed. */
const INTERRUPT_TIMEOUT_MS = 1_000;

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
  const { endpoint } = request;
  const levels = endpoint ? (endpoint.efforts ?? []) : await levelsFor(request.model.id, provider);
  let effort: string | undefined;
  if (request.thinking !== undefined) {
    // A Go model's catalog may not have been read yet in this runner; its
    // saved level was valid when it was chosen, so pass a level Codex knows.
    effort =
      levels.some((level) => level === request.thinking) ||
      (!endpoint && levels.length === 0 && KNOWN_EFFORTS.has(request.thinking))
        ? request.thinking
        : undefined;
    if (!effort) {
      context.log(
        `[codex] ${request.model.name} has no "${request.thinking}" reasoning level; using the default.`
      );
    }
  }
  // An endpoint's model decides itself when no level was chosen.
  if (effort === undefined && !request.thinking && !endpoint && levels.length) {
    effort = levels.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : levels[0];
  }
  return {
    provider,
    ...(effort !== undefined && { effort: effort as ModelReasoningEffort }),
  };
}

/** The Codex SDK's client for a one-shot answer: this CODEX_HOME, and the API key when there is one. */
function codexFor(home: CodexHome, plan: Plan): Codex {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const file = codexPath();
  return new Codex({
    ...(file && { codexPathOverride: file }),
    env: codexEnv(home, plan.provider.id),
    // `CODEX_API_KEY` wins over auth.json, so a run with a sign-in gets none.
    ...(plan.provider.id === "openai" && apiKey && !home.signIn ? { apiKey } : {}),
  });
}

/** The settings a turn's thread starts or goes on with, beside those in config.toml. */
function threadParams(request: AgentRequest, plan: Plan, home: CodexHome, workdir: string): ThreadParams {
  return {
    model: modelId(request),
    cwd: workdir,
    approvalPolicy: "never",
    // A guarded run's sandbox is the permission profile in its config.toml,
    // which Codex ignores when it is given a mode. Named here too: a resumed
    // thread keeps the permissions it was saved with (another run's paths, or
    // none at all) unless they are given again.
    ...(home.guard ? {} : { sandbox: "danger-full-access" as const }),
    config: {
      ...(home.guard && { default_permissions: PROFILE }),
      ...(plan.effort && { model_reasoning_effort: plan.effort }),
    },
  };
}

/** Start Codex for a turn, signed in. */
async function startCodex(
  home: CodexHome,
  plan: Plan,
  onNotification: (notification: Notification) => void
): Promise<AppServer> {
  const env = codexEnv(home, plan.provider.id);
  // Codex only reads it from there in `codex exec`, so it is told. It keeps
  // the key in its memory: neither a file nor its environment has it.
  delete env.CODEX_API_KEY;
  const apiKey = plan.provider.id === "openai" && !home.signIn ? openAiKey() : undefined;
  const codex = new AppServer({
    file: codexBinary(),
    env,
    config: [
      ...(home.guard ? [`default_permissions = ${JSON.stringify(PROFILE)}`] : []),
      ...(apiKey ? [`cli_auth_credentials_store = "ephemeral"`] : []),
    ],
    onNotification,
  });
  try {
    await codex.initialize();
    if (apiKey) await codex.request("account/login/start", { type: "apiKey", apiKey });
    const { account, requiresOpenaiAuth } = await codex.request("account/read", { refreshToken: false });
    if (!account && requiresOpenaiAuth) throw new Error("Not logged in.");
    return codex;
  } catch (err) {
    await codex.close();
    throw err;
  }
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
  let codex: AppServer | undefined;
  let writer: TranscriptWriter | undefined;
  /** Why the turn failed, from its end or a thrown error. */
  let failure: string | undefined;
  /** The reply to everything the model has read is done. */
  let completed = false;
  let lastError: string | undefined;
  /** What a resumed thread had used before this run. */
  let before: Usage | undefined;
  let rollout: RolloutReader | undefined;
  let compactions = 0;
  /**
   * The ids of the items under way, by Codex's. That is a call's id from the
   * model, and some number theirs anew in every response.
   */
  const itemIds = new Map<string, string>();
  let items = 0;
  /** How much of each item's text has been written to the reply. */
  const written = new Map<string, number>();
  /** The part of its summary each reasoning item is at. */
  const summaryPart = new Map<string, number>();
  /** Tool calls already added, so a later update doesn't add the block again. */
  const announced = new Set<string>();

  let threadId: string | undefined;
  /** The turn that goes on now, which takes what the user sends. */
  let turnId: string | undefined;
  /** What the user sent that isn't in the thread yet, in the order it was written. */
  const unread = new Map<string, SteeredText>();
  /** In the thread, but the model hasn't answered since. */
  let taken: string[] = [];
  /** Messages given to the turn, until Codex says whether it takes them. */
  const steering = new Set<Promise<void>>();
  let onTurnEnd: (turn: Notifications["turn/completed"]["turn"]) => void = () => {};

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

  /** Give the turn a message. Codex adds it to the next request, once the tool calls under way have ended. */
  const steer = (message: SteeredText) => {
    if (!codex || !threadId || !turnId) return;
    const sent = codex
      .request("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: textInput(message.text),
        clientUserMessageId: message.id,
      })
      .then(
        () => {},
        // The turn has just ended: the message starts the next one.
        (err: unknown) => log("[codex]", `The turn didn't take a message: ${errorMessage(err)}`)
      )
      .finally(() => steering.delete(sent));
    steering.add(sent);
  };

  /** The model answers: it has read the messages in the thread. */
  const readMessages = () => {
    if (!taken.length) return;
    completed = false;
    for (const id of taken) reply.userMessageRead?.(id);
    taken = [];
  };

  const handle = ({ method, params }: Notification) => {
    // Other threads are Codex's own subagents.
    if ("threadId" in params && params.threadId && params.threadId !== threadId) return;
    switch (method) {
      case "turn/started":
        turnId = params.turn.id;
        progress({ step: "Thinking" });
        return;
      case "turn/completed":
        turnId = undefined;
        onTurnEnd(params.turn);
        return;
      case "error":
        // Mostly the reconnects Codex retries itself; the turn either
        // completes or ends with the error that says why.
        lastError = errorText(params.error);
        log("[codex]", lastError);
        return;
      case "warning":
        // Codex reports an unknown model's missing metadata this way; it is
        // expected for Go models and not a failed call.
        if (!/Model metadata for .* not found/i.test(params.message)) lastError = params.message;
        log("[codex]", params.message);
        return;
      case "configWarning":
        log("[codex]", [params.summary, params.details].filter(Boolean).join(" "));
        return;
      case "turn/plan/updated":
        readMessages();
        announceTool({ id: `plan-${params.turnId}`, name: "update_plan", input: { plan: params.plan } });
        return;
      case "item/agentMessage/delta":
        readMessages();
        writeText(itemId(params.itemId), params.delta);
        return;
      case "item/reasoning/summaryTextDelta": {
        readMessages();
        const id = itemId(params.itemId);
        const part = summaryPart.get(id) ?? params.summaryIndex;
        summaryPart.set(id, params.summaryIndex);
        writeReasoning(id, part === params.summaryIndex ? params.delta : `\n\n${params.delta}`);
        return;
      }
      case "item/started":
      case "item/completed": {
        const done = method === "item/completed";
        handleItem({ ...params.item, id: itemId(params.item.id) }, done);
        if (done) itemIds.delete(params.item.id);
        void followRollout();
        return;
      }
    }
  };

  const itemId = (id: string) => {
    const known = itemIds.get(id) ?? `item_${items++}`;
    itemIds.set(id, known);
    return known;
  };

  const writeText = (id: string, text: string) => {
    if (!text) return;
    if (!written.has(id)) reply.beginText();
    written.set(id, (written.get(id) ?? 0) + text.length);
    reply.text(text);
    progress({ step: "Writing the reply" });
  };

  const writeReasoning = (id: string, text: string) => {
    if (!text) return;
    if (!written.has(id)) reply.beginThinking();
    written.set(id, (written.get(id) ?? 0) + text.length);
    reply.thinking(text);
    progress({ step: "Thinking" });
  };

  const handleItem = (item: ThreadItem, done: boolean) => {
    if (item.type === "userMessage") {
      // Codex repeats a message when it adds it to the thread.
      if (item.clientId && unread.delete(item.clientId)) taken.push(item.clientId);
      return;
    }
    readMessages();
    switch (item.type) {
      case "agentMessage":
        if (!done) return;
        // What wasn't streamed, if anything.
        writeText(item.id, item.text.slice(written.get(item.id) ?? 0));
        reply.endBlock?.();
        return;
      case "reasoning":
        if (!done) {
          reply.beginThinking();
          progress({ step: "Thinking" });
          return;
        }
        if (!written.has(item.id)) {
          writeReasoning(item.id, (item.summary.length ? item.summary : item.content).join("\n\n"));
        }
        reply.endBlock?.();
        return;
      case "commandExecution":
        announceTool({ id: item.id, name: "shell", input: { command: item.command } });
        if (done) {
          reply.toolResult(item.id, item.aggregatedOutput ?? "", item.status !== "completed");
          progress({ step: "Reading the results" });
        } else {
          reply.toolStarted?.(item.id);
        }
        return;
      case "fileChange": {
        const changes = item.changes.map((change) => ({ path: change.path, kind: change.kind.type }));
        announceTool({ id: item.id, name: "apply_patch", input: { changes } });
        if (done) {
          const text = changes
            .map(
              (change) =>
                `${change.kind === "add" ? "Added" : change.kind === "delete" ? "Deleted" : "Updated"} ${change.path}`
            )
            .join("\n");
          reply.toolResult(item.id, text || "Patch applied.", item.status !== "completed");
        } else {
          reply.toolStarted?.(item.id);
        }
        return;
      }
      case "mcpToolCall": {
        const name = item.server === "apex" ? item.tool : `mcp__${item.server}__${item.tool}`;
        announceTool({ id: item.id, name, input: toRecord(item.arguments) });
        if (done) {
          const failed = item.status !== "completed";
          const text = item.error?.message ?? (failed ? "The tool call failed." : mcpResultText(item.result));
          reply.toolResult(item.id, text, failed || Boolean(item.error));
          progress({ step: "Reading the results" });
        } else {
          reply.toolStarted?.(item.id);
        }
        return;
      }
      case "webSearch":
        announceTool({ id: item.id, name: "web_search", input: { query: item.query } });
        if (done) reply.toolResult(item.id, `Searched the web for "${item.query}".`, false);
        else reply.toolStarted?.(item.id);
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

  let stopListening = () => {};
  // Interrupting the turn ends the commands it runs; closing Codex, which a
  // stop does either way, is all that matters if that doesn't work.
  const onAbort = () => {
    if (codex && threadId && turnId) codex.request("turn/interrupt", { threadId, turnId }).catch(() => {});
    setTimeout(() => void codex?.close(), INTERRUPT_TIMEOUT_MS).unref();
  };
  signal.addEventListener("abort", onAbort, { once: true });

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
      workdir: context.workdir,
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

    // Continue the saved thread when there is one; a transcript Codex can't
    // use starts a new thread with the text history, as if it weren't there.
    let resumed: string | undefined;
    let savedFile: string | undefined;
    if (request.resume) {
      try {
        const saved = await readTranscript(request.resume.transcript, workdir);
        const file = await restoreSession(saved, home.dir);
        resumed = saved.threadId;
        before = rolloutUsage(saved.lines).total;
        rollout = new RolloutReader(home.dir, resumed);
        await rollout.skip(file);
        savedFile = saved.sessionFile;
        log("[codex]", `Continuing thread ${resumed} (${saved.lines.length} entries).`);
      } catch (err) {
        log(
          "[codex]",
          `Can't continue the saved session (${errorMessage(err)}); starting a new one.`
        );
      }
    }
    writer = new TranscriptWriter({
      file: context.transcript,
      home: home.dir,
      cwd: workdir,
    });

    const server = await startCodex(home, plan, (notification) => {
      // Nothing produced after a stop is reported.
      if (signal.aborted && notification.method !== "turn/completed") return;
      // Before anything of this event is shown.
      maskRefreshed();
      handle(notification);
    });
    codex = server;
    if (signal.aborted) return { status: "aborted" };
    const params = threadParams(request, plan, home, workdir);
    const { thread } = resumed
      ? await server.request("thread/resume", { ...params, threadId: resumed, excludeTurns: true })
      : await server.request("thread/start", params);
    threadId = thread.id;
    // From here on the transcript follows the thread's rollout.
    writer.start(thread.id, savedFile);
    rollout ??= new RolloutReader(home.dir, thread.id);

    progress({ thinking: plan.effort ?? "default" });
    stopListening =
      context.steering?.listen((message) => {
        unread.set(message.id, message);
        steer(message);
      }) ?? stopListening;

    let next: { text: string; id?: string } | undefined = {
      text: request.resume ? buildResumePrompt(request, request.resume) : buildPrompt(request),
    };
    while (next && !signal.aborted) {
      const ended = new Promise<Notifications["turn/completed"]["turn"]>((resolve) => (onTurnEnd = resolve));
      const { id, text } = next;
      const started = await server.request("turn/start", {
        threadId: thread.id,
        input: textInput(text),
        ...(id && { clientUserMessageId: id }),
      });
      turnId = started.turn.id;
      // The rest of what was sent before the turn began goes on into it.
      for (const message of unread.values()) if (message.id !== id) steer(message);
      const turn = await Promise.race([ended, server.gone]);
      // Codex may have refused what was sent just as the turn ended.
      await Promise.all(steering);
      if (turn.status !== "completed") {
        // The reply was done, and only the answer to a later message failed
        // before it began: that message starts a run of its own.
        if (!completed) failure = turn.error ? errorText(turn.error) : "Codex stopped before finishing its turn.";
        break;
      }
      readMessages();
      completed = true;
      next = unread.values().next().value;
    }
  } catch (err) {
    if (!signal.aborted) {
      failure ??= errorMessage(err);
      log("[codex]", `The Codex run failed: ${failure}`);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    stopListening();
    await codex?.close();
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

/** An error of Codex's, with what it says about the cause. */
const errorText = ({ message, additionalDetails }: TurnError) =>
  additionalDetails ? `${message} (${additionalDetails})` : message;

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

/** The text of an MCP tool result, for the reply's tool block. */
function mcpResultText(value: Extract<ThreadItem, { type: "mcpToolCall" }>["result"]): string {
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
  if (value.structuredContent) return JSON.stringify(value.structuredContent);
  return "";
}

/** A missing or rejected credential points at the settings page. */
export function describeError(message: string, endpoint?: RequestEndpoint): string {
  const first = message.split("\n")[0].trim().replace(/\.$/, "");
  if (endpoint) {
    if (/\b40[13]\b|unauthorized|forbidden|api key/i.test(message)) {
      return endpoint.service
        ? `${first}. Check your ${endpoint.service} plan, and its key in Settings → Model secrets.`
        : `${first}. Check the key for ${endpoint.baseUrl} in Settings → Model secrets.`;
    }
    if (/\b40[45]\b/.test(message)) {
      if (endpoint.service) return `${first}. ${endpoint.service} may no longer have "${endpoint.model}"; choose another model.`;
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
