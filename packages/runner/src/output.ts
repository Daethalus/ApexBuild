// Turns what the agent produces into runner events: the run's assistant
// message (`ReplyWriter`) and the session panel's view of the agent
// (`AgentTracker`).
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { AgentProgress, AgentReply } from "@apex/agent";
import {
  addTokens,
  type AgentSession,
  type AgentStatus,
  type ChatTool,
  NO_TOKENS,
  type RunStats,
} from "@apex/protocol/sessions";
import type { RunnerEventBody } from "@apex/protocol/runner";

import { redactText, StreamRedactor } from "./redact.ts";

/** Tool results are cut to this length for display; the model sees them in full. */
const MAX_TOOL_OUTPUT_CHARS = 4_000;

type Emit = (event: RunnerEventBody) => void;

const newMessageId = () => `msg-${randomUUID()}`;

/**
 * Builds the run's assistant message from streamed pieces. Reading what the
 * user sent while the agent worked ends the message, and the next piece
 * starts another.
 */
export class ReplyWriter implements AgentReply {
  #messageId = newMessageId();
  readonly #emit: Emit;
  readonly #onRead: (id: string) => void;
  /** The current message has been started. */
  #open = false;
  #started = false;
  #finished = false;
  #hasText = false;
  /** Next text starts a new block (e.g. after a tool call): separate it. */
  #separate = false;
  #thinkingSince: number | null = null;
  #thinkingMs = 0;
  #reasoningChars = 0;
  /** A reasoning phase was closed; the next one starts a new paragraph. */
  #reasoningEnded = false;
  /** The run's tool calls, each with the message it is on. */
  readonly #tools = new Map<string, { tool: ChatTool; messageId: string }>();
  /** When each tool call that runs now started. */
  readonly #toolsSince = new Map<string, number>();
  /** What was streamed last: text and reasoning are masked as one stream each. */
  readonly #stream = new StreamRedactor();
  #streaming: "text-delta" | "reasoning-delta" = "text-delta";

  constructor(emit: Emit, onRead: (id: string) => void = () => {}) {
    this.#emit = emit;
    this.#onRead = onRead;
  }

  /** The message being written, or the next one if none is. */
  get messageId() {
    return this.#messageId;
  }

  /** Something the user can see has been written, or the agent has read a message sent meanwhile. */
  get started() {
    return this.#started;
  }

  beginThinking() {
    if (this.#finished) return;
    this.#thinkingSince ??= Date.now();
  }

  thinking(delta: string) {
    if (!delta || this.#finished) return;
    this.#start();
    this.beginThinking();
    if (this.#reasoningEnded) {
      delta = `\n\n${delta}`;
      this.#reasoningEnded = false;
    }
    this.#reasoningChars += delta.length;
    this.#write("reasoning-delta", delta);
  }

  beginText() {
    if (this.#finished) return;
    this.#endThinking();
    this.#flush();
    if (this.#hasText) this.#separate = true;
  }

  text(delta: string) {
    if (!delta || this.#finished) return;
    this.#start();
    this.#endThinking();
    if (this.#separate) {
      delta = `\n\n${delta}`;
      this.#separate = false;
    }
    this.#hasText = true;
    this.#write("text-delta", delta);
  }

  endBlock() {
    if (this.#finished) return;
    this.#flush({ blockEnd: true });
  }

  tool(tool: ChatTool) {
    if (this.#finished) return;
    // A call that was still running when its message ended stays on it.
    const known = this.#tools.get(tool.id);
    if (!known) this.#start();
    this.#endThinking();
    this.#flush();
    const messageId = known?.messageId ?? this.#messageId;
    this.#tools.set(tool.id, { tool, messageId });
    this.#emit({ type: "tool-updated", messageId, tool });
  }

  toolStarted(id: string) {
    if (!this.#toolsSince.has(id)) this.#toolsSince.set(id, Date.now());
  }

  toolResult(id: string, result: string, isError: boolean) {
    const known = this.#tools.get(id)?.tool;
    if (!known) return;
    const tool = this.#timed(known);
    // Before it is cut, which could leave a part of a secret nobody recognises.
    const output = redactText(result);
    this.tool(
      isError
        ? { ...tool, state: "output-error", errorText: truncate(output) || "The tool failed." }
        : { ...tool, state: "output-available", output: truncate(output) }
    );
  }

  /** Attach a file the run uploaded (`send_file`) to this message. */
  attach(fileId: string) {
    if (this.#finished) return;
    this.#start();
    this.#flush();
    this.#emit({ type: "file-attached", messageId: this.#messageId, fileId });
  }

  userMessageRead(id: string) {
    if (this.#finished) return;
    this.#endThinking();
    this.#flush();
    if (this.#open) this.#emit({ type: "message-finish", messageId: this.#messageId });
    this.#emit({ type: "user-message-read", messageId: id });
    this.#onRead(id);
    this.#started = true;
    this.#open = false;
    this.#messageId = newMessageId();
    this.#hasText = false;
    this.#separate = false;
    this.#thinkingMs = 0;
    this.#reasoningChars = 0;
    this.#reasoningEnded = false;
  }

  /**
   * Close the message; tool calls that never got a result are marked
   * interrupted. Anything written afterwards is ignored.
   */
  finish() {
    if (this.#finished) return;
    this.#endThinking();
    this.#flush();
    for (const { tool, messageId } of this.#tools.values()) {
      if (tool.state === "input-streaming" || tool.state === "input-available") {
        const interrupted: ChatTool = { ...this.#timed(tool), state: "output-error", errorText: "Interrupted." };
        this.#emit({ type: "tool-updated", messageId, tool: interrupted });
      }
    }
    if (this.#open) this.#emit({ type: "message-finish", messageId: this.#messageId });
    this.#finished = true;
  }

  /** A tool call that ended just now, with how long it ran. */
  #timed(tool: ChatTool): ChatTool {
    const since = this.#toolsSince.get(tool.id);
    if (since === undefined) return tool;
    this.#toolsSince.delete(tool.id);
    // The clock may have been set back meanwhile.
    return { ...tool, durationMs: Math.max(0, Date.now() - since) };
  }

  /** Emit streamed text, except an end that may be the start of a secret value. */
  #write(type: "text-delta" | "reasoning-delta", delta: string) {
    if (this.#streaming !== type) this.#flush();
    this.#streaming = type;
    const safe = this.#stream.push(delta);
    if (safe) this.#emit({ type, messageId: this.#messageId, delta: safe });
  }

  /**
   * Emit what `#write` held back. At the end of a block, another of the same
   * kind may still go on with it; after anything else, nothing does.
   */
  #flush(options?: { blockEnd: boolean }) {
    const rest = this.#stream.flush(options);
    if (rest) this.#emit({ type: this.#streaming, messageId: this.#messageId, delta: rest });
  }

  #endThinking() {
    if (this.#thinkingSince === null) return;
    this.#thinkingMs += Date.now() - this.#thinkingSince;
    this.#thinkingSince = null;
    // With thinking display omitted there is nothing to close.
    if (!this.#reasoningChars) return;
    this.#reasoningEnded = true;
    this.#flush();
    this.#emit({
      type: "reasoning-end",
      messageId: this.#messageId,
      duration: Math.max(1, Math.round(this.#thinkingMs / 1000)),
    });
  }

  #start() {
    this.#started = true;
    if (this.#open) return;
    this.#open = true;
    this.#emit({ type: "message-start", messageId: this.#messageId });
  }
}

/** The session panel's view of the agent; sent whenever it changes. */
export class AgentTracker {
  readonly #emit: Emit;
  #agent: AgentSession;
  /** What the run's earlier attempts used. */
  #before: RunStats = {};

  constructor(agentName: string, emit: Emit) {
    this.#emit = emit;
    this.#agent = {
      manager: {
        name: agentName,
        model: "—",
        status: "running",
        step: "Starting",
        stats: {},
      },
    };
  }

  /** Another runtime or model secret takes over. It counts from zero, so keep what the run used until now. */
  beginAttempt() {
    this.#before = this.#agent.manager.stats;
  }

  update(patch: AgentProgress & { status?: AgentStatus; model?: string; runtime?: string }) {
    const m = this.#agent.manager;
    const next = {
      ...m,
      status: patch.status ?? m.status,
      step: patch.step ?? m.step,
      model: patch.model ?? m.model,
      runtime: patch.runtime ?? m.runtime,
      thinking: patch.thinking ?? m.thinking,
      stats: {
        ...m.stats,
        ...(patch.tokens && { tokens: addTokens(this.#before.tokens ?? NO_TOKENS, patch.tokens) }),
        ...(patch.costUsd !== undefined && { costUsd: (this.#before.costUsd ?? 0) + patch.costUsd }),
        ...(patch.compactions !== undefined && {
          compactions: (this.#before.compactions ?? 0) + patch.compactions,
        }),
        // Not a sum: each attempt fills a context of its own.
        ...(patch.context && { context: patch.context }),
      },
    };
    if (patch.status === undefined && isDeepStrictEqual(next, m)) return;
    this.#agent = { ...this.#agent, manager: next };
    this.#emit({ type: "agent-updated", agent: structuredClone(this.#agent) });
  }
}

function truncate(text: string) {
  return text.length > MAX_TOOL_OUTPUT_CHARS
    ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… (${text.length - MAX_TOOL_OUTPUT_CHARS} more characters)`
    : text;
}
