// Session tools: the chats with the workspace's manager agents. `chat` is the
// one to reach for: it creates (or reuses) a session, sends the message and
// waits for the agent's reply.
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  ChatMessage,
  SessionDetail,
  SessionProgress,
  SessionProgressTool,
  SessionSummary,
} from "@apex/protocol/sessions";
import { z } from "zod";

import { ApexInputError, type ApexClient } from "../client.ts";
import type { RunInfo, RunStatus } from "../types.ts";
import { ok, resolveAgent, runTool, type ToolContext, when, clip } from "./common.ts";

const TERMINAL: readonly RunStatus[] = ["completed", "cancelled", "failed"];

const WORKSPACE_ARG = "Workspace slug or id. Defaults to APEX_WORKSPACE, or your only workspace.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The text of a message: its text blocks, or its latest stored version. */
function messageText(message: ChatMessage): string {
  if (message.blocks?.length) {
    const text = message.blocks
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return (message.versions.at(-1) ?? "").trim();
}

function toolText(message: ChatMessage, max = 300): string[] {
  return (message.tools ?? []).map((tool) => {
    const output =
      tool.output === undefined
        ? tool.errorText
          ? `error: ${clip(tool.errorText, max)}`
          : tool.state === "output-available"
            ? ""
            : tool.state
        : clip(
            typeof tool.output === "string" ? tool.output : JSON.stringify(tool.output),
            max
          );
    const input = Object.keys(tool.input ?? {}).length
      ? ` ${clip(JSON.stringify(tool.input), 240)}`
      : "";
    return `  [tool ${tool.name}]${input}${output ? ` → ${output}` : ""}`;
  });
}

/** The messages of the agent's latest turn: everything after the last user message. */
function latestTurn(session: SessionDetail): ChatMessage[] {
  let lastUser = -1;
  session.messages.forEach((message, index) => {
    if (message.role === "user") lastUser = index;
  });
  return session.messages.slice(lastUser + 1).filter((message) => message.role === "assistant");
}

function replyText(session: SessionDetail): string {
  const replies = latestTurn(session)
    .map((message) => messageText(message))
    .filter(Boolean);
  return replies.length ? replies.join("\n\n---\n\n") : "";
}

function sessionStatus(
  session: Pick<SessionSummary, "activeRun" | "waitingForSubagents" | "lastRun">
): string {
  if (session.activeRun) return `${session.activeRun.status} (run ${session.activeRun.id})`;
  if (session.waitingForSubagents) return "waiting for subagents";
  if (session.lastRun) return `last run ${session.lastRun.status}`;
  return "idle";
}

function activityLine(session: Pick<SessionSummary, "activity">): string {
  return session.activity ? ` · activity: ${session.activity}` : "";
}

function lastActivity(session: Pick<SessionSummary, "lastActivityAt" | "updatedAt">): string {
  return when(session.lastActivityAt ?? session.updatedAt);
}

function sessionLine(session: SessionSummary): string {
  const flags = [
    session.archivedAt ? "archived" : null,
    session.pinnedAt ? "pinned" : null,
  ].filter(Boolean);
  return `- "${session.title}" — id ${session.id} · ${sessionStatus(session)} · updated ${when(session.updatedAt)} · last activity ${lastActivity(session)}${activityLine(session)}${
    flags.length ? ` · ${flags.join(", ")}` : ""
  }`;
}

function attachmentLines(messages: ChatMessage[]): string[] {
  return messages.flatMap((message) =>
    (message.attachments ?? []).map(
      (file) => `- ${file.name} (${file.contentType}, ${(file.size / 1024).toFixed(1)} KB) id ${file.id}`
    )
  );
}

/** A readable transcript of one session, capped so a huge chat stays usable. */
function sessionText(session: SessionDetail, options: { tools: boolean; maxChars?: number }): string {
  const header: string[] = [
    `Session ${session.id}: "${session.title}"`,
    `Status: ${sessionStatus(session)} · created ${when(session.createdAt)} · updated ${when(session.updatedAt)} · last activity ${lastActivity(session)}`,
    ...(session.activity ? [`Activity: ${session.activity}`] : []),
  ];
  if (session.archivedAt) header.push(`Archived: ${when(session.archivedAt)}`);
  if (session.agent) {
    const manager = session.agent.manager;
    header.push(`Manager: ${manager.name} (${manager.model}${manager.runtime ? `, ${manager.runtime}` : ""})`);
  }
  if (session.repositories.length) {
    header.push(
      `Repositories: ${session.repositories
        .map((repo) => `${repo.name}@${repo.branch}${repo.pushedSha ? ` (${repo.pushedSha.slice(0, 7)})` : ""}`)
        .join(", ")}`
    );
  }
  if (session.subagents.length) {
    header.push(
      `Subagents: ${session.subagents
        .map((subagent) => `${subagent.title} [${subagent.status}]`)
        .join(", ")}`
    );
  }
  const attachments = attachmentLines(session.messages);
  if (attachments.length) header.push(`Attached files:\n${attachments.join("\n")}`);

  const lines: string[] = [header.join("\n"), "", "---", ""];
  const max = options.maxChars ?? 120_000;
  let used = lines.join("\n").length;
  let omitted = 0;
  for (const message of session.messages) {
    const who = message.role === "user" ? "user" : "assistant";
    const kind = message.kind === "subagent-report" ? " (subagent report)" : "";
    const text = messageText(message);
    const tools = options.tools ? toolText(message) : [];
    const files = (message.attachments ?? []).map(
      (file) => `  [file ${file.name} · ${file.contentType}]`
    );
    const block = [
      `### ${who}${kind}`,
      text || (tools.length ? "" : "(no text)"),
      ...(tools.length ? ["", ...tools] : []),
      ...(files.length ? ["", ...files] : []),
      "",
    ].join("\n");
    if (used + block.length > max) {
      omitted += 1;
      continue;
    }
    used += block.length;
    lines.push(block);
  }
  if (omitted) {
    lines.push(
      `… ${omitted} message${omitted === 1 ? "" : "s"} omitted (the transcript is long; read it in Apex).`
    );
  }
  return lines.join("\n").trim();
}

/** Poll the session until the run ends, or the timeout passes. */
async function waitForRun(
  client: ApexClient,
  workspace: string,
  sessionId: string,
  runId: string | undefined,
  timeoutSeconds: number
): Promise<{ session: SessionDetail; run: RunInfo | null; timedOut: boolean }> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let session = await client.session(workspace, sessionId);
  let delay = 750;
  for (;;) {
    const run = runId
      ? ([session.activeRun, session.lastRun].find((candidate) => candidate?.id === runId) ?? null)
      : null;
    if (runId) {
      if (run && TERMINAL.includes(run.status)) return { session, run, timedOut: false };
    } else if (!session.activeRun) {
      return { session, run: session.lastRun ?? null, timedOut: false };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { session, run: run ?? session.activeRun ?? session.lastRun ?? null, timedOut: true };
    }
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 1.5, 3_000);
    session = await client.session(workspace, sessionId);
  }
}

const runLine = (run: RunInfo | null): string =>
  run
    ? `Run ${run.id}: ${run.status}${run.error ? ` — ${run.error}` : ""}`
    : "No run has started yet.";

/**
 * What a message that didn't start a run is doing:
 * the session was working, so it waits behind the run in progress.
 */
const queuedLine = (queued: { messageId: string }): string =>
  `The session is still working, so the message is queued (${queued.messageId}); it starts when its current reply ends. Read the session with get_session afterwards.`;

/** A content type for the upload routes, by file extension. */
function contentTypeFor(name: string): string {
  const types: Record<string, string> = {
    ".avif": "image/avif",
    ".csv": "text/csv",
    ".gif": "image/gif",
    ".html": "text/html",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".json": "application/json",
    ".md": "text/markdown",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".txt": "text/plain",
    ".webp": "image/webp",
    ".zip": "application/zip",
  };
  return types[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}

/** One line for a tool call in the progress view. */
function progressToolLine(tool: SessionProgressTool, index: number): string {
  const state =
    tool.state === "input-streaming" || tool.state === "input-available" || tool.state === "approval-requested" || tool.state === "approval-responded"
      ? "running"
      : tool.state === "output-available"
        ? "ok"
        : tool.state === "output-error"
          ? "failed"
          : tool.state === "output-denied"
            ? "denied"
            : tool.state;
  const input = tool.input ? ` — ${clip(tool.input, 160)}` : "";
  const output = tool.output ? ` → ${clip(tool.output, 240)}` : "";
  return `  ${index}. [${state}] ${tool.name}${input}${output}`;
}

/** A compact progress report for a session, small enough to poll. */
function progressText(progress: SessionProgress, since?: string): string {
  const { session } = progress;
  const lines: string[] = [
    `Session ${session.id}: "${session.title}"`,
    `Status: ${sessionStatus(session)} · created ${when(session.createdAt)} · updated ${when(session.updatedAt)} · last activity ${lastActivity(session)}${activityLine(session)}`,
    `Tool calls: ${progress.toolCalls} · commits: ${progress.commits} · tests: ${
      progress.tests
        ? `${progress.tests.status}${progress.tests.command ? ` (${clip(progress.tests.command, 120)})` : ""}`
        : "unknown"
    }`,
    "",
    progress.recentTools.length
      ? `${since ? "Tool calls updated since" : "Last"} ${progress.recentTools.length} tool call${progress.recentTools.length === 1 ? "" : "s"}:`
      : since
        ? "No tool calls updated since."
        : "No tool calls recorded yet.",
    ...progress.recentTools.map(progressToolLine),
  ];
  if (progress.events !== undefined) {
    if (progress.sinceTruncated) {
      lines.push("", "Older activity was trimmed from the event log; showing the retained tail.");
    }
    lines.push("", `New activity since ${since ?? "the cursor"}:`);
    if (progress.events.length) {
      for (const event of progress.events) {
        lines.push(`  - ${when(event.at)} [${event.type}] ${event.summary}`);
      }
    } else {
      lines.push("  (none)");
    }
  }
  lines.push(
    "",
    `Cursor: ${progress.cursor}${progress.more ? " (more activity remains)" : ""}. Pass since: ${progress.cursor} to get only newer activity.`
  );
  return lines.join("\n");
}

export function registerSessionTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_sessions",
    {
      title: "List sessions",
      description:
        "List your chat sessions in a workspace, newest first, with their run status, real last activity and what an active run is doing. Use get_session to read one, or get_session_progress to watch a running one.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        archived: z.boolean().optional().describe("List archived sessions instead of the sidebar."),
        limit: z.number().int().min(1).max(200).optional().describe("Most sessions to list (default 30)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const sessions = args.archived
          ? await ctx.client.archivedSessions(workspace)
          : await ctx.client.sessions(workspace);
        const limit = args.limit ?? 30;
        const shown = sessions.slice(0, limit);
        return ok(
          [
            `Sessions in ${workspace}: ${sessions.length}${args.archived ? " archived" : ""}${
              sessions.length > shown.length ? ` (showing ${shown.length})` : ""
            }`,
            ...shown.map(sessionLine),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "get_session",
    {
      title: "Read a session",
      description:
        "Read one session's details and transcript: messages, the agent's replies, subagents, repositories and run status. Use list_sessions to find the id; for a running session's lightweight progress without the transcript, use get_session_progress.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().describe("The session's id."),
        include_tool_calls: z
          .boolean()
          .optional()
          .describe("Include the agent's tool calls and their results (default false)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const session = await ctx.client.session(workspace, args.session_id);
        return ok(sessionText(session, { tools: args.include_tool_calls ?? false }));
      })
  );

  server.registerTool(
    "get_session_progress",
    {
      title: "Session progress",
      description:
        "Lightweight progress view of a session, made for polling a running one: status, real last activity and what the agent is doing now, tool-call count, the last N tool calls with truncated results, commits pushed, the latest test result, and (with since) only newer activity. Small: use this instead of get_session with include_tool_calls while an agent works.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().describe("The session's id."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("How many recent tool calls to show (default 10)."),
        since: z
          .string()
          .optional()
          .describe("Only show activity after this cursor (the cursor a previous call returned) or ISO 8601 time."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const progress = await ctx.client.sessionProgress(workspace, args.session_id, {
          ...(args.limit !== undefined && { limit: args.limit }),
          ...(args.since !== undefined && { since: args.since }),
        });
        return ok(progressText(progress, args.since));
      })
  );

  server.registerTool(
    "create_session",
    {
      title: "Create a session",
      description:
        "Create a new chat session in a workspace. With `message`, also sends it and starts a run; use chat to also wait for the reply.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        title: z.string().optional().describe("The session's title. Apex picks one from the first message when omitted."),
        message: z.string().optional().describe("First message to send. The run starts in the background."),
        agent_id: z.string().optional().describe("Manager agent id or name. Defaults to the workspace's default manager."),
        attachments: z
          .array(z.string())
          .optional()
          .describe("File ids from attach_file, to send with the message."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const session = await ctx.client.createSession(workspace, {
          ...(args.title ? { title: args.title } : {}),
        });
        if (!args.message && !args.attachments?.length) {
          return ok(`Created session ${session.id} "${session.title}" in ${workspace}.`);
        }
        const agentId = args.agent_id
          ? (await resolveAgent(ctx.client, workspace, args.agent_id)).id
          : undefined;
        const started = await ctx.client.startRun(workspace, session.id, {
          message: args.message ?? "",
          ...(agentId ? { agentId } : {}),
          ...(args.attachments?.length ? { attachments: args.attachments } : {}),
        });
        return ok(
          started.run
            ? `Created session ${session.id} "${session.title}" in ${workspace}.\n${runLine(started.run)}\nWait with wait_for_run, or read the session with get_session.`
            : `Created session ${session.id} "${session.title}" in ${workspace}.\n${queuedLine(started.queued!)}`
        );
      })
  );

  server.registerTool(
    "send_message",
    {
      title: "Send a message",
      description:
        "Send a message to an existing session and start the agent's run. Returns immediately; use wait_for_run or get_session to read the reply. If the session is still working on a reply, the message is queued and starts once that run ends. Use chat to send and wait in one call.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().describe("The session's id."),
        message: z.string().describe("What to ask the agent. May be empty when attaching files."),
        agent_id: z.string().optional().describe("Manager agent id or name for this reply."),
        attachments: z
          .array(z.string())
          .optional()
          .describe("File ids from attach_file, to send with the message."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        if (!args.message.trim() && !args.attachments?.length) {
          throw new ApexInputError("Write a message or attach at least one file.");
        }
        const agentId = args.agent_id
          ? (await resolveAgent(ctx.client, workspace, args.agent_id)).id
          : undefined;
        const started = await ctx.client.startRun(workspace, args.session_id, {
          message: args.message,
          ...(agentId ? { agentId } : {}),
          ...(args.attachments?.length ? { attachments: args.attachments } : {}),
        });
        return ok(
          started.run
            ? `${runLine(started.run)}\nSession ${args.session_id} in ${workspace}. Use wait_for_run (run_id ${started.run.id}) to wait for the reply.`
            : `${queuedLine(started.queued!)}\nSession ${args.session_id} in ${workspace}.`
        );
      })
  );

  server.registerTool(
    "chat",
    {
      title: "Chat with an Apex agent",
      description:
        "Send a message to a session and wait for the manager agent's reply. Creates a session when session_id is omitted. Apex agents do real work, so replies can take minutes; if the wait ends first, the run keeps going — call wait_for_run. A message sent while the session still works is queued and this returns at once: read the session later.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().optional().describe("An existing session to continue. Omit to create one."),
        title: z.string().optional().describe("Title for the new session (ignored with session_id)."),
        message: z.string().describe("What to ask the agent."),
        agent_id: z.string().optional().describe("Manager agent id or name. Defaults to the session's or workspace's default."),
        attachments: z
          .array(z.string())
          .optional()
          .describe("File ids from attach_file, to send with the message."),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(900)
          .optional()
          .describe("How long to wait for the reply (default 180). The run keeps going after a timeout."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const session = args.session_id
          ? await ctx.client.session(workspace, args.session_id)
          : await ctx.client.createSession(workspace, {
              ...(args.title ? { title: args.title } : {}),
            });
        const agentId = args.agent_id
          ? (await resolveAgent(ctx.client, workspace, args.agent_id)).id
          : undefined;
        const started = await ctx.client.startRun(workspace, session.id, {
          message: args.message,
          ...(agentId ? { agentId } : {}),
          ...(args.attachments?.length ? { attachments: args.attachments } : {}),
        });
        if (!started.run) {
          return ok(
            [
              `Session ${session.id} "${session.title}" in ${workspace}`,
              queuedLine(started.queued!),
            ].join("\n")
          );
        }
        const run = started.run;
        const waited = await waitForRun(
          ctx.client,
          workspace,
          session.id,
          run.id,
          args.timeout_seconds ?? 180
        );
        const reply = replyText(waited.session);
        const head = [
          `Session ${session.id} "${waited.session.title}" in ${workspace}`,
          runLine(waited.run),
        ].join("\n");
        if (waited.timedOut) {
          return ok(
            [head, `\n(The run is still going after ${args.timeout_seconds ?? 180}s. Call wait_for_run with run_id ${run.id} to keep waiting.)`, reply ? `\nPartial reply:\n${reply}` : ""]
              .join("\n")
              .trim()
          );
        }
        return ok(
          [
            head,
            waited.run?.status === "failed" && waited.run.error ? `Error: ${waited.run.error}` : "",
            "",
            reply || "(The agent finished without a text reply.)",
          ]
            .filter((line) => line !== "")
            .join("\n")
        );
      })
  );

  server.registerTool(
    "wait_for_run",
    {
      title: "Wait for a run",
      description:
        "Wait for an agent run to finish and return its status and reply. Use after send_message or when chat timed out.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().describe("The session's id."),
        run_id: z
          .string()
          .optional()
          .describe("The run to wait for. Omit to wait until the session has no active run."),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(900)
          .optional()
          .describe("How long to wait (default 180). The run keeps going after a timeout."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const waited = await waitForRun(
          ctx.client,
          workspace,
          args.session_id,
          args.run_id,
          args.timeout_seconds ?? 180
        );
        const reply = replyText(waited.session);
        const head = runLine(waited.run);
        if (waited.timedOut) {
          return ok(
            [head, `Still running after ${args.timeout_seconds ?? 180}s. Call wait_for_run again.`, reply ? `\nReply so far:\n${reply}` : ""]
              .join("\n")
              .trim()
          );
        }
        return ok(
          [
            head,
            waited.run?.status === "failed" && waited.run.error ? `Error: ${waited.run.error}` : "",
            "",
            reply || "(The agent finished without a text reply.)",
          ]
            .filter((line) => line !== "")
            .join("\n")
        );
      })
  );

  server.registerTool(
    "stop_session",
    {
      title: "Stop a session",
      description: "Stop everything running in a session: its active run and all of its subagents.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().describe("The session's id."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        await ctx.client.stopSession(workspace, args.session_id);
        return ok(`Stopped session ${args.session_id}.`);
      })
  );

  server.registerTool(
    "archive_session",
    {
      title: "Archive or restore a session",
      description:
        "Archive a session so it leaves the sidebar (nothing is deleted), or restore it with archived=false.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().describe("The session's id."),
        archived: z.boolean().optional().describe("true to archive (default), false to restore."),
      },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        if (args.archived === false) {
          await ctx.client.unarchiveSession(workspace, args.session_id);
          return ok(`Restored session ${args.session_id} to the sidebar.`);
        }
        await ctx.client.archiveSession(workspace, args.session_id);
        return ok(`Archived session ${args.session_id}. Its messages and files are kept.`);
      })
  );

  server.registerTool(
    "delete_session",
    {
      title: "Delete a session",
      description:
        "Delete a session for good, with its messages, files and runs. Archiving keeps it instead. This can't be undone.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().describe("The session's id."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        await ctx.client.deleteSession(workspace, args.session_id);
        return ok(`Deleted session ${args.session_id}.`);
      })
  );

  server.registerTool(
    "attach_file",
    {
      title: "Attach a file to a session",
      description:
        "Upload a file from this machine to a session, then pass the returned id in `attachments` to chat, send_message or create_session. The MCP server must be able to read the path.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        session_id: z.string().describe("The session the file belongs to."),
        path: z.string().describe("Path to the file on this machine."),
        name: z.string().optional().describe("Name to give it in Apex. Default: the file's base name."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const name = args.name?.trim() || path.basename(args.path);
        const limits = await ctx.client.chatOptions(workspace);
        let bytes: Uint8Array;
        try {
          bytes = await readFile(args.path);
        } catch (error) {
          throw new ApexInputError(
            `Could not read ${args.path}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        if (bytes.byteLength > limits.files.maxBytes) {
          throw new ApexInputError(
            `${name} is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB; this server allows at most ${(limits.files.maxBytes / 1024 / 1024).toFixed(0)} MB per file.`
          );
        }
        const file = await ctx.client.uploadSessionFile(workspace, args.session_id, {
          name,
          bytes,
          contentType: contentTypeFor(name),
        });
        return ok(
          `Uploaded ${file.name} (${file.contentType}, ${(file.size / 1024).toFixed(1)} KB) as file ${file.id}. Pass it in \`attachments\` when sending the message.`
        );
      })
  );
}
