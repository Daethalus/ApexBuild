// Contract between the worker and an agent: the code that actually produces
// a reply (for example `@apex/agent-claude-sdk` or `@apex/agent-pi`). The worker owns everything
// around a run: the backend connection, cancellation and time limits, the
// scratch directory, and turning what the agent writes into protocol events.
// An agent only has to generate the reply.
//
// Types only. An agent package (a "runtime" in the app's terms) exports
// `createAgent(): Agent`. When a run's first runtime fails before writing
// anything, the worker tries the agent's next model, so report a
// failure that happens up front (bad credentials, unknown model) as
// `{ status: "failed" }` without touching `context.reply`.
import type { RuntimeModel } from "@apex/protocol/agents";
import type { EndpointModelLimits, ModelEndpoint } from "@apex/protocol/model-endpoints";
import type { ChatTool, RunStats } from "@apex/protocol/sessions";
import type { RunAssignment } from "@apex/protocol/runner";

/**
 * What the agent may touch.
 * - "sandbox": everything, with no approval. Its sandbox is the boundary
 *   (isolation `container` or `vm`), or there is none, because the user gave
 *   agents full access to their own computer (`RunAssignment.fullAccess`).
 * - "workdir": the agent runs on a machine that isn't a sandbox (isolation
 *   `none`). File tools stay inside `context.workdir`, shell commands run
 *   only inside an OS-level sandbox or not at all, web requests reach public
 *   addresses only, and the paths in `APEX_DENY_READ` and the runner's
 *   credentials stay unreadable.
 */
export type Confinement = "sandbox" | "workdir";

export interface Agent {
  /**
   * The confinements this runtime can enforce. Default: ["sandbox"]: a
   * runtime that doesn't say otherwise may only run where the sandbox is the
   * boundary. A run that needs `workdir` treats the runtime as unavailable
   * and goes on with the agent's next model.
   */
  readonly confinements?: readonly Confinement[];

  /**
   * The models this runtime can run in the worker's environment, in
   * preference order. The worker reports them to the backend at startup and
   * every minute, so the agent editor can offer the models workers actually have
   * (credentials and catalogs differ between SDKs and machines).
   */
  listModels(): Promise<RuntimeModel[]>;

  /**
   * Generate one reply, writing it to `context.reply` as it is produced, and
   * resolve once it is done.
   *
   * Report failures as `{ status: "failed" }` with a message for the user
   * rather than throwing; a throw fails the run with the error's message.
   * When `context.signal` aborts, the reply is closed and anything written
   * after that is ignored: stop as soon as possible and resolve with
   * `{ status: "aborted" }`.
   */
  run(request: AgentRequest, context: AgentContext): Promise<AgentOutcome>;

  /**
   * Answer one prompt with plain text, for small jobs next to the reply such
   * as titling the session. No tools, no history and as little thinking as
   * the model allows; nothing is shown to the user. Optional: without it the
   * worker skips those jobs. Throws on failure; stops when `context.signal`
   * aborts.
   */
  complete?(request: CompletionRequest, context: CompletionContext): Promise<string>;
}

/** The service of the user's choice that serves a run's model, for a runtime that can call it. */
export type RequestEndpoint = ModelEndpoint &
  EndpointModelLimits & {
    /** Empty when the service takes no key. */
    apiKey: string;
    /** The service's own id for the model. */
    model: string;
    /** What the service is called, for messages, when it is one ApexBuild knows. */
    service?: string;
    /** Sent with every request, besides the key. */
    headers?: Record<string, string>;
  };

export type CompletionRequest = {
  /** The system prompt: what to produce and how. */
  instructions: string;
  prompt: string;
  /** Model to use, from the runtime's own catalog (the run's model). */
  model: { id: string; name: string };
  /** Upper bound on the answer's length, for runtimes that can set one. */
  maxTokens: number;
  /** As in `AgentRequest`. */
  credential?: string;
  /** As in `AgentRequest`. */
  endpoint?: RequestEndpoint;
};

export type CompletionContext = Pick<AgentContext, "signal" | "log" | "saveSecret">;

/** What to reply to, and how. */
export type AgentRequest = Pick<RunAssignment, "prompt" | "history"> & {
  /** The configured agent's instructions (its system prompt). May be long. */
  instructions: string;
  /** Append after `instructions`. Replaces each runtime's environment text. */
  environment: string;
  /** Model to use, from the runtime's own catalog. */
  model: { id: string; name: string };
  /**
   * Thinking or effort level the agent was configured with, one of the
   * `RuntimeThinking.levels` this runtime reported for the model. Absent: use
   * the runtime's default. The catalog may have changed since the agent was
   * saved, so clamp or ignore a level the model no longer accepts.
   */
  thinking?: string;
  /**
   * The environment variable with the credential to sign in with, when the
   * environment may hold more than one the model's provider takes. Absent: the
   * runtime's own order.
   */
  credential?: string;
  /**
   * The OpenAI-compatible endpoint that serves the model, for one of the
   * user's own. `model.id` is then the catalog's id, not the endpoint's. Its
   * key is only here, not in the environment.
   */
  endpoint?: RequestEndpoint;
  /** Platform tools to offer next to the runtime's own tools. */
  tools: AgentTool[];
  /**
   * Whether the runtime's built-in in-process subagents stay available
   * (Claude's `Agent` tool). False for managers.
   */
  builtinSubagents: boolean;
  /** What this attempt may touch. See `Confinement`. */
  confinement: Confinement;
  /**
   * What the user can do about a limit of guarded mode, as a sentence to end
   * an error message with. Absent when there is nothing (`server` mode).
   */
  guardedAdvice?: string;
  /**
   * A transcript this runtime saved in an earlier run of the session
   * (`AgentContext.transcript`), to continue that SDK session instead of
   * starting a new one from the text history. Only ever given to the runtime
   * that wrote it. A runtime that can't use it (corrupt, unknown format)
   * starts a new session with the full history as if it were absent.
   */
  resume?: AgentResume;
};

export type AgentResume = {
  /** The transcript, on disk, as the runtime wrote it. Read it; don't change it. */
  transcript: string;
  /**
   * How many messages at the start of `history` the transcript already
   * holds; the later ones are new to it (`buildResumePrompt`).
   */
  covered: number;
  /**
   * The transcript ends in an earlier attempt at `prompt` that stopped
   * before it finished; continue that attempt rather than starting over.
   */
  retry?: { error?: string };
};

export type AgentTool = {
  name: string;
  description: string;
  /** JSON Schema, `type: "object"`. Backend tools use a provider-safe subset. */
  inputSchema: Record<string, unknown>;
  /** Never throws; problems come back as `isError`. */
  execute(
    input: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<{ text: string; isError: boolean }>;
};

export type AgentContext = {
  reply: AgentReply;
  /** Updates the agent panel the user sees next to the chat. */
  progress(update: AgentProgress): void;
  /**
   * The directory the agent may work in (its cwd). A fresh, empty one by
   * default, deleted after the run; the worker can be configured to hand out a
   * fixed directory instead, which then outlives the run.
   */
  workdir: string;
  /**
   * Where to keep this run's transcript: the runtime's SDK session in a
   * format of its own, holding the resumed transcript (if any) and everything
   * after it. Keep it up to date as the run goes (append as the SDK writes):
   * the worker saves it with the Apex session while the run is going and once
   * it is done, so the next run, or a retry of this one, can continue it
   * (`AgentRequest.resume`). The file doesn't exist yet. Absent: nothing is
   * saved.
   */
  transcript?: string;
  /**
   * Replace one of the workspace's model secrets (an account's, for a
   * director run) with a value the runtime refreshed during the run (Codex's
   * ChatGPT sign-in rotates its tokens). The worker only accepts names the
   * run was given; a secret from the worker's own environment is ignored.
   * `previous` is the value it replaces, which tells which secret it is when
   * the user has several of that name.
   * Best effort: a failure must not fail the run. Absent: nothing is kept.
   */
  saveSecret?(name: string, value: string, previous: string): Promise<void>;
  /**
   * Mask a credential in what the run sends out, in addition to those the
   * runner knows: one the runtime found or refreshed itself.
   */
  maskSecret?(value: string): void;
  /**
   * What the user writes for the agent to read while it works. A runtime whose
   * SDK can take input during a turn subscribes; without that, the messages
   * start turns of their own after this one. Absent: there can be none.
   */
  steering?: AgentSteering;
  /** Aborted when the run must stop: cancelled, out of time, or abandoned by the backend. */
  signal: AbortSignal;
  /** Diagnostics for whoever operates the worker; never shown to the user. */
  log(...args: unknown[]): void;
};

export interface AgentSteering {
  /**
   * Get the messages the agent hasn't read: `take` is called right away with
   * those that wait, in the order they were written, and then with each new
   * one. Give them to the SDK so that the model reads them as soon as it can,
   * without losing the work under way, and report each with
   * `AgentReply.userMessageRead`. One that isn't reported is given to the
   * runtime the run goes on with, or starts a turn of its own after this run,
   * so nothing is lost when the agent finishes first. Returns the function
   * that stops it: from then on no more messages come.
   */
  listen(take: (message: SteeredText) => void): () => void;
}

/** A message for the agent, its files already in the working directory and named in the text. */
export type SteeredText = { id: string; text: string };

/**
 * What changed since the last report. The statistics are running totals of this
 * run alone: an SDK that continues a saved session (`AgentRequest.resume`) goes
 * on counting from its earlier runs' total, which the runtime takes off.
 */
export type AgentProgress = RunStats & {
  /** What the agent is doing right now, e.g. "Thinking" or "Running WebSearch". */
  step?: string;
  /**
   * Thinking or effort level the agent runs at, e.g. "medium" or "adaptive".
   * Shown in the agent panel and on the workers page.
   */
  thinking?: string;
};

/**
 * The run's assistant message, written as it streams. Reasoning, text and
 * tool calls may come in any order; the writer separates text blocks and
 * times the reasoning and the tool calls. When the agent reads a message the
 * user sent meanwhile (`userMessageRead`), what follows is a new one.
 */
export interface AgentReply {
  /** Reasoning started. Its duration counts from here, even if no reasoning text is shown. */
  beginThinking(): void;
  /** Append to the visible reasoning. */
  thinking(delta: string): void;
  /** A new text block starts; it is set apart from earlier text. */
  beginText(): void;
  /** Append to the reply's text (GitHub-flavored Markdown). */
  text(delta: string): void;
  /**
   * The text or reasoning block being written is complete: show all of it now.
   * The end of streamed text may be held back while it could be the start of
   * a credential, so call this as soon as the SDK says a block ended.
   */
  endBlock?(): void;
  /** Add a tool call, or replace the one with the same `id`. */
  tool(tool: ChatTool): void;
  /**
   * Tool call `id` runs now; its duration counts from the first time this is
   * called. Leave it out when the start isn't known: the call then has none.
   */
  toolStarted?(id: string): void;
  /** Record the result of tool call `id`. Long output is shortened for display. */
  toolResult(id: string, output: string, isError: boolean): void;
  /**
   * The model goes on having read message `id` of `AgentContext.steering`.
   * Call it when the first of the model's output after the message starts, not when the SDK
   * accepts the message: a request that fails must leave it unread.
   */
  userMessageRead?(id: string): void;
}

export type AgentOutcome =
  | { status: "completed" }
  | { status: "failed"; error: string }
  /** `signal` was aborted before the agent finished. */
  | { status: "aborted" };
