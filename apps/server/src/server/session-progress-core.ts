// Pure helpers behind a session's lightweight progress view: tool-call
// summaries, commit and test heuristics, and `since` event summaries. No
// database access, so they can be unit-tested on their own.
import {
  type ChatMessage,
  type ChatTool,
  formatToolDuration,
  type SessionEvent,
  type SessionProgressEvent,
  type SessionProgressTool,
  type SessionTestOutcome,
} from "@apex/protocol/sessions";

/** Longest input summary one tool call contributes. */
const TOOL_INPUT_CHARS = 180;
/** Longest result summary one tool call contributes. */
const TOOL_OUTPUT_CHARS = 400;
/** Longest one-line event summary. */
const EVENT_SUMMARY_CHARS = 200;
/** At most this many summarized events in one response; the rest wait for the next poll. */
export const MAX_PROGRESS_EVENTS = 100;

/** A tool call with the message that holds it. */
export type ProgressToolCall = {
  messageId: string;
  tool: ChatTool;
};

/** A raw event row as the `since` query reads it. */
export type ProgressEventRow = {
  seq: number;
  at: Date | string;
  event: SessionEvent;
};

/** What a `since` argument addresses: an event cursor or an ISO timestamp. */
export type ProgressSince =
  | { kind: "cursor"; seq: number }
  | { kind: "at"; at: Date };

/** One line, trimmed, with no run of whitespace, cut at `max` characters. */
export function oneLine(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function outputText(tool: ChatTool): string {
  if (tool.errorText) return `error: ${tool.errorText}`;
  if (tool.output === undefined) return "";
  return typeof tool.output === "string"
    ? tool.output
    : (() => {
        try {
          return JSON.stringify(tool.output);
        } catch {
          return String(tool.output);
        }
      })();
}

function inputText(tool: ChatTool): string {
  const input = tool.input ?? {};
  if (typeof input.command === "string" && input.command.trim()) return input.command;
  if (typeof input.cmd === "string" && input.cmd.trim()) return input.cmd;
  try {
    return JSON.stringify(input);
  } catch {
    return "";
  }
}

/** Whether a tool call's name looks like a shell tool that takes a command. */
const SHELL_TOOL = /^(?:bash|shell|sh|zsh|powershell|exec|exec_command|run_command|terminal)$/i;

/**
 * A command that runs a test suite, matched from common runners. Kept
 * conservative: a false positive would misreport tests, so only commands
 * that clearly name a test runner match.
 */
const TEST_COMMAND =
  /(?:^|[\s;&|("'=])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w:.-]+)?|(?:npx\s+)?(?:vitest|jest|mocha|ava|tap|pytest|py\.test|tox|nox|rspec|phpunit|ctest)|python3?\s+-m\s+(?:pytest|unittest)|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+(?:-\S+\s+)*test|gradle\w*\s+test|make\s+test|node\s+--test|deno\s+test|bundle\s+exec\s+rspec)(?=$|[\s;&|)])/i;

function testCommand(tool: ChatTool): string | null {
  const command = inputText(tool).trim();
  if (command && TEST_COMMAND.test(command)) return command;
  // A dedicated test tool (e.g. `run_tests`) has no shell command.
  if (!command && !SHELL_TOOL.test(tool.name) && /(?:^|[_-])tests?(?:$|[_-])/i.test(tool.name)) {
    return tool.name;
  }
  return null;
}

function testStatus(tool: ChatTool): SessionTestOutcome["status"] {
  if (
    tool.state === "input-streaming" ||
    tool.state === "input-available" ||
    tool.state === "approval-requested" ||
    tool.state === "approval-responded"
  ) {
    return "running";
  }
  if (tool.state === "output-error" || tool.state === "output-denied") return "failed";
  const output = outputText(tool);
  // A shell wrapper can hide the exit status (`npm test || true`), so also
  // recognize the failure lines common test runners print.
  if (
    /\b(?:exit (?:code|status)|exited with (?:code|status)) [1-9]\d*\b/i.test(output) ||
    /\btest result: FAILED\b/i.test(output) ||
    /\b[1-9]\d*\s+(?:tests?\s+)?failed\b/i.test(output) ||
    /^\s*(?:FAIL|FAILED)\b/m.test(output) ||
    /(?:^|\s)[✗✘]\s/.test(output)
  ) {
    return "failed";
  }
  return "passed";
}

function progressTool(call: ProgressToolCall): SessionProgressTool {
  const { tool, messageId } = call;
  const output = outputText(tool);
  return {
    id: tool.id,
    messageId,
    name: tool.name,
    state: tool.state,
    input: oneLine(inputText(tool), TOOL_INPUT_CHARS),
    ...(output && { output: oneLine(output, TOOL_OUTPUT_CHARS) }),
    ...(tool.durationMs !== undefined && { durationMs: tool.durationMs }),
  };
}

/** Flatten one session's messages into tool calls in call order. */
export function toolCallsOf(
  messages: Pick<ChatMessage, "id" | "tools">[]
): ProgressToolCall[] {
  const calls: ProgressToolCall[] = [];
  for (const message of messages) {
    for (const tool of message.tools ?? []) calls.push({ messageId: message.id, tool });
  }
  return calls;
}

/**
 * The counts and recent tool calls a progress view shows. `onlyIds`, when
 * given, limits `recentTools` to tools touched since a poll cursor; the totals
 * and test/commit summary always cover the whole conversation.
 */
export function summarizeProgressTools(
  calls: ProgressToolCall[],
  options: { limit: number; onlyIds?: Set<string> }
): {
  toolCalls: number;
  commits: number;
  tests: SessionTestOutcome | null;
  recentTools: SessionProgressTool[];
} {
  let commits = 0;
  let tests: SessionTestOutcome | null = null;
  for (const { tool } of calls) {
    if (tool.name === "push_repository" && tool.state === "output-available") {
      const pushed = /Pushed\s+(\d+)\s+commits?\b/i.exec(outputText(tool));
      commits += pushed ? Number(pushed[1]) : 1;
    }
    const command = testCommand(tool);
    if (command) tests = { status: testStatus(tool), command: oneLine(command, TOOL_INPUT_CHARS) };
  }
  const shown = options.onlyIds
    ? calls.filter(({ tool }) => options.onlyIds!.has(tool.id))
    : calls;
  return {
    toolCalls: calls.length,
    commits,
    tests,
    recentTools: shown.slice(-options.limit).map(progressTool),
  };
}

function iso(at: Date | string): string {
  return typeof at === "string" ? at : at.toISOString();
}

function messageText(message: ChatMessage): string {
  if (message.blocks?.length) {
    const text = message.blocks
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join(" ");
    if (text.trim()) return text;
  }
  return message.versions[0] ?? "";
}

function summarizeEvent(event: SessionEvent): string | null {
  switch (event.type) {
    case "message-added": {
      const who = event.message.role === "user" ? "User" : event.message.kind === "subagent-report" ? "Subagent report" : "Assistant";
      const text = oneLine(messageText(event.message), 120);
      if (!text) return who === "Assistant" ? "Assistant started replying" : who;
      return `${who}: ${text}`;
    }
    case "message-removed":
      return "Message removed";
    case "text-delta":
      return "Writing the reply";
    case "reasoning-delta":
      return "Thinking";
    case "reasoning-end":
      return event.duration ? `Finished thinking (${event.duration}s)` : "Finished thinking";
    case "tool-updated": {
      const tool = event.tool;
      const input = oneLine(inputText(tool), 120);
      const took = tool.durationMs === undefined ? "" : `, ${formatToolDuration(tool.durationMs)}`;
      return `Tool ${tool.name} (${tool.state}${took})${input ? `: ${input}` : ""}`;
    }
    case "message-finished":
      return "Reply finished";
    case "run-updated":
      return `Run ${event.run.status}${event.run.waiting ? ` (${event.run.waiting})` : ""}${event.run.error ? `: ${event.run.error}` : ""}`;
    case "session-updated":
      return `Title: ${event.title}`;
    case "attachment-added":
      return `File attached: ${event.attachment.name}`;
    case "subagent-updated":
      return `Subagent "${event.subagent.title}" ${event.subagent.status}${event.subagent.step ? `: ${event.subagent.step}` : ""}`;
    case "queue-updated":
      return event.queued.length ? `Queue: ${event.queued.length} waiting` : "Queue empty";
    // Agent steps change frequently and are already the session's `activity`.
    case "agent-updated":
    case "autonomy-updated":
    case "archive-updated":
    case "repository-updated":
      return null;
  }
}

/**
 * Summarize the events after a cursor. Consecutive streamed text/reasoning
 * deltas for one message collapse into one entry, so a busy reply does not
 * flood the list. Stops once `maxEvents` entries exist, leaving the rest for
 * the next poll (`more`).
 */
export function summarizeProgressEvents(
  rows: ProgressEventRow[],
  maxEvents = MAX_PROGRESS_EVENTS
): {
  events: SessionProgressEvent[];
  changedToolIds: Set<string>;
  processedSeq: number | null;
  more: boolean;
} {
  const events: SessionProgressEvent[] = [];
  const changedToolIds = new Set<string>();
  let processedSeq: number | null = null;
  let more = false;
  let delta: { type: "text-delta" | "reasoning-delta"; messageId: string; index: number } | null = null;

  for (const row of rows) {
    const { event } = row;
    const at = iso(row.at);

    if (event.type === "text-delta" || event.type === "reasoning-delta") {
      if (delta && delta.type === event.type && delta.messageId === event.messageId) {
        const last = events[delta.index];
        if (last) {
          last.seq = row.seq;
          last.at = at;
          processedSeq = row.seq;
          continue;
        }
      }
      if (events.length >= maxEvents) {
        more = true;
        break;
      }
      events.push({
        seq: row.seq,
        at,
        type: event.type,
        summary: summarizeEvent(event) ?? event.type,
      });
      delta = { type: event.type, messageId: event.messageId, index: events.length - 1 };
      processedSeq = row.seq;
      continue;
    }
    delta = null;

    const summary = summarizeEvent(event);
    if (!summary) {
      processedSeq = row.seq;
      continue;
    }
    if (events.length >= maxEvents) {
      more = true;
      break;
    }
    if (event.type === "tool-updated") changedToolIds.add(event.tool.id);
    events.push({ seq: row.seq, at, type: event.type, summary: oneLine(summary, EVENT_SUMMARY_CHARS) });
    processedSeq = row.seq;
  }

  return { events, changedToolIds, processedSeq, more };
}
