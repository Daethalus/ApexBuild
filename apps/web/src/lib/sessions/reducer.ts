// Applies session events to session state. Shared by the server (which keeps
// its materialized copy of each session up to date) and the browser (which
// applies the same events from the SSE stream), so both always agree.
import {
  type AgentSession,
  type ChatBlock,
  type ChatMessage,
  type ChatTool,
  isTerminalRunStatus,
  type QueuedMessage,
  type RunInfo,
  type RunStatus,
  type SessionAutonomy,
  type SessionEventEnvelope,
  type SessionRun,
  type Subagent,
} from "@apex/protocol/sessions";

export type SessionState = {
  title: string;
  /** ISO 8601 */
  updatedAt: string;
  messages: ChatMessage[];
  agent: AgentSession | null;
  activeRun: RunInfo | null;
  /** Manager agent of the latest run (see `SessionDetail.agentId`). */
  agentId: string | null;
  /**
   * Every run and what it used (`SessionDetail.runs`). Absent on the server:
   * the runs table is the source of truth.
   */
  runs?: SessionRun[];
  /** Subagents spawned in this session, oldest first. */
  subagents: Subagent[];
  /**
   * How much autonomy the session has (`SessionDetail.autonomy`). The column
   * is the source of truth; `autonomy-updated` carries every change.
   */
  autonomy?: SessionAutonomy;
  /**
   * Messages waiting for the active run to end (docs/queued-messages.md).
   * Absent on the server: the queue table is the source of
   * truth and every change carries the whole list.
   */
  queued?: QueuedMessage[];
};

function updateMessage(
  state: SessionState,
  id: string,
  fn: (m: ChatMessage) => ChatMessage
): SessionState {
  const index = state.messages.findIndex((m) => m.id === id);
  if (index === -1) return state;
  const messages = state.messages.slice();
  messages[index] = fn(messages[index]);
  return { ...state, messages };
}

/** Returns the next state; never mutates `state`. Unknown ids are ignored. */
export function applySessionEvent(
  state: SessionState,
  event: SessionEventEnvelope
): SessionState {
  switch (event.type) {
    case "message-added": {
      // Idempotent: replaces an existing message with the same id (e.g. the
      // optimistic copy the client inserted before the server confirmed it).
      const message = { ...event.message, sentAt: event.message.sentAt ?? event.at };
      const exists = state.messages.some((m) => m.id === message.id);
      return {
        ...state,
        updatedAt: event.at,
        messages: exists
          ? state.messages.map((m) => (m.id === message.id ? message : m))
          : [...state.messages, message],
      };
    }

    case "message-removed":
      return { ...state, messages: state.messages.filter((m) => m.id !== event.messageId) };

    case "reasoning-delta":
      return updateMessage(state, event.messageId, (m) =>
        withBlocks(m, (blocks) => appendBlockText(blocks, "reasoning", event.delta)));

    case "reasoning-end":
      return updateMessage(state, event.messageId, (m) =>
        withBlocks(m, (blocks) => endReasoning(blocks, event.duration)));

    case "text-delta":
      return updateMessage(state, event.messageId, (m) =>
        withBlocks(m, (blocks) => appendBlockText(blocks, "text", event.delta)));

    case "tool-updated":
      return updateMessage(state, event.messageId, (m) =>
        withBlocks(m, (blocks) => upsertToolBlock(blocks, event.tool)));

    case "message-finished":
      return {
        ...updateMessage(state, event.messageId, (m) => finishMessage(m, event.at)),
        updatedAt: event.at,
      };

    case "run-updated": {
      const runs = state.runs && withRun(state.runs, event.run, event.at);
      if (!isTerminalRunStatus(event.run.status)) {
        return { ...state, runs, activeRun: event.run, agentId: event.run.agentId ?? state.agentId };
      }
      // A run that ends (even abnormally) leaves nothing in a streaming state.
      return {
        ...state,
        runs,
        updatedAt: event.at,
        activeRun: state.activeRun?.id === event.run.id ? null : state.activeRun,
        agent:
          state.activeRun && state.activeRun.id !== event.run.id
            ? state.agent
            : endedAgent(state.agent, event.run.status),
        messages: state.messages.map((m) => (m.streaming ? finishMessage(m, event.at) : m)),
      };
    }

    case "session-updated":
      return { ...state, title: event.title, updatedAt: event.at };

    case "agent-updated": {
      const manager = event.agent?.manager;
      return {
        ...state,
        agent: event.agent,
        runs: manager
          ? state.runs?.map((run) =>
              run.id === event.runId
                ? { ...run, agentName: manager.name, model: manager.model, runtime: manager.runtime, ...manager.stats }
                : run
            )
          : state.runs,
      };
    }

    case "attachment-added":
      return updateMessage(state, event.messageId, (m) =>
        m.attachments?.some((a) => a.id === event.attachment.id)
          ? m
          : { ...m, attachments: [...(m.attachments ?? []), event.attachment] }
      );

    case "subagent-updated": {
      const exists = state.subagents.some((s) => s.id === event.subagent.id);
      return {
        ...state,
        updatedAt: event.at,
        subagents: exists
          ? state.subagents.map((s) => (s.id === event.subagent.id ? event.subagent : s))
          : [...state.subagents, event.subagent],
      };
    }

    case "queue-updated":
      return { ...state, updatedAt: event.at, queued: event.queued };

    case "autonomy-updated":
      return { ...state, updatedAt: event.at, autonomy: event.autonomy };

    case "archive-updated":
      // Beside the conversation too (`SessionSummary.archivedAt`), and no change
      // of it: the session keeps its place in the lists.
      return state;

    case "repository-updated":
      // Repositories sit beside the conversation (`SessionDetail.repositories`),
      // not in this state: the page keeps them in its own copy.
      return { ...state, updatedAt: event.at };
  }
}

/** The session's runs after `run` changed at `at`, as the server's table has them. */
function withRun(runs: SessionRun[], run: RunInfo, at: string): SessionRun[] {
  const known = runs.find((r) => r.id === run.id);
  const next: SessionRun = {
    ...(known ?? { id: run.id, trigger: run.trigger ?? "user", createdAt: at }),
    status: run.status,
    ...(run.status === "running" && !known?.startedAt && { startedAt: at }),
    ...(isTerminalRunStatus(run.status) && { finishedAt: at }),
  };
  return known ? runs.map((r) => (r === known ? next : r)) : [...runs, next];
}

/**
 * The agent's panel once its run has ended. The runner says so itself, unless
 * it was cut off: then the panel would show it at work forever. The words are
 * the runner's (packages/runner/src/index.ts).
 */
export function endedAgent(agent: AgentSession | null, status: RunStatus): AgentSession | null {
  if (!agent || agent.manager.status === "completed" || agent.manager.status === "failed") return agent;
  const end =
    status === "completed"
      ? { status: "completed" as const, step: "Reply delivered" }
      : status === "cancelled"
        ? { status: "completed" as const, step: "Stopped by user" }
        : { status: "failed" as const, step: "Run failed" };
  return { ...agent, manager: { ...agent.manager, ...end } };
}

function finishMessage(m: ChatMessage, at: string): ChatMessage {
  // A run that ends (even abnormally) leaves nothing in a streaming state;
  // reasoning phases that never ended keep their text, just not the flag.
  return {
    ...withBlocks(m, (blocks) =>
      blocks.map((b) => (b.type === "reasoning" && b.streaming ? { ...b, streaming: false } : b))
    ),
    streaming: false,
    sentAt: at,
  };
}

/** A message's blocks: as stored, or rebuilt from the flat fields of a message written before blocks existed. */
export function blocksOf(m: ChatMessage): ChatBlock[] {
  if (m.blocks) return m.blocks;
  const blocks: ChatBlock[] = [];
  if (m.reasoning?.text) {
    blocks.push({
      type: "reasoning",
      id: "reasoning-1",
      text: m.reasoning.text,
      ...(m.reasoning.duration !== undefined && { duration: m.reasoning.duration }),
      ...(m.reasoning.streaming && { streaming: true }),
    });
  }
  for (const tool of m.tools ?? []) blocks.push({ type: "tool", ...tool });
  if (m.versions[0]) blocks.push({ type: "text", id: "text-1", text: m.versions[0] });
  return blocks;
}

/**
 * Apply `fn` to the message's blocks, then re-derive the flat fields
 * (`versions`, `reasoning`, `tools`) from the result. Those stay identical to
 * what the events built before blocks existed, so every other consumer of a
 * message — subagent results, search, the plain-text copy — keeps working.
 */
function withBlocks(m: ChatMessage, fn: (blocks: ChatBlock[]) => ChatBlock[]): ChatMessage {
  const blocks = fn(blocksOf(m));
  const reasoning = blocks.filter((b): b is Extract<ChatBlock, { type: "reasoning" }> => b.type === "reasoning");
  const text = blocks.filter((b): b is Extract<ChatBlock, { type: "text" }> => b.type === "text");
  const tools = blocks.filter((b): b is Extract<ChatBlock, { type: "tool" }> => b.type === "tool");
  const closed = reasoning.reduce((sum, b) => sum + (b.duration ?? 0), 0);
  return {
    ...m,
    blocks,
    reasoning: reasoning.length
      ? {
          text: reasoning.map((b) => b.text).join("\n\n"),
          ...(reasoning.some((b) => b.duration !== undefined) && { duration: closed }),
          ...(reasoning.some((b) => b.streaming) && { streaming: true }),
        }
      : undefined,
    tools: tools.length ? tools.map(({ type: _type, ...tool }) => tool) : undefined,
    // No blocks and no text (a message that never streamed): leave it be.
    versions:
      text.length || m.blocks
        ? [text.map((b) => b.text).join("\n\n"), ...m.versions.slice(1)]
        : m.versions,
  };
}

/** Append streamed text to the last open block of `kind`, or start a new one. */
function appendBlockText(
  blocks: ChatBlock[],
  kind: "reasoning" | "text",
  delta: string
): ChatBlock[] {
  if (!delta) return blocks;
  const last = blocks.at(-1);
  // A reasoning block is open only while its phase streams; a text block
  // always is (consecutive paragraphs flow into the same segment).
  if (
    last?.type === kind &&
    (kind === "text" || (last.type === "reasoning" && last.streaming))
  ) {
    return [...blocks.slice(0, -1), { ...last, text: last.text + delta }];
  }
  const id = `${kind}-${blocks.filter((b) => b.type === kind).length + 1}`;
  // Runners prefix a new segment with a paragraph break for the old flat view;
  // blocks are rendered apart, so drop it.
  const body = delta.replace(/^(?:\r?\n)+/, "");
  return [
    ...blocks,
    { type: kind, id, text: body, ...(kind === "reasoning" && { streaming: true }) },
  ];
}

/**
 * Close the open reasoning phase. `duration` counts every phase so far, so
 * this one thought for the difference.
 */
function endReasoning(blocks: ChatBlock[], duration: number): ChatBlock[] {
  const index = blocks.findLastIndex((b) => b.type === "reasoning");
  if (index === -1) return blocks;
  const block = blocks[index];
  if (block.type !== "reasoning" || !block.streaming) return blocks;
  const before = blocks
    .slice(0, index)
    .filter((b): b is Extract<ChatBlock, { type: "reasoning" }> => b.type === "reasoning");
  const elapsed = Math.max(1, duration - before.reduce((sum, b) => sum + (b.duration ?? 0), 0));
  return [
    ...blocks.slice(0, index),
    { ...block, duration: elapsed, streaming: false },
    ...blocks.slice(index + 1),
  ];
}

/** Add a tool call at the end of the reply, or update one already there in place. */
function upsertToolBlock(blocks: ChatBlock[], tool: ChatTool): ChatBlock[] {
  const index = blocks.findIndex((b) => b.type === "tool" && b.id === tool.id);
  if (index === -1) return [...blocks, { type: "tool", ...tool }];
  return [...blocks.slice(0, index), { type: "tool", ...tool }, ...blocks.slice(index + 1)];
}
