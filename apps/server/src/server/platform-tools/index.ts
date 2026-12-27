// The platform-tool endpoint's implementation: authenticate the run, check
// the tool is allowed, validate input with the tool's Zod schema, execute the
// handler and its idempotency row in one transaction, and return the text the
// model reads. Tool-level problems are `isError` results, not HTTP errors.
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import type { PlatformToolCall, PlatformToolResult } from "@apex/protocol/runner";

import { db, type Tx } from "../db/index.ts";
import { workspaces } from "../db/schema.ts";
import { runToolCalls, sessions, subagents } from "../db/schema.ts";
import { authorize, type RunnerAccess } from "../runs.ts";
import { loadRunEnvValues } from "../env-vars-store.ts";
import { redactSecrets, redactSecretsIn } from "../secrets.ts";
import { stripNul } from "../sessions-store.ts";
import { SubagentError } from "../subagents.ts";
import { TaskError } from "../tasks-store.ts";
import { toolFor } from "./registry.ts";
import { ToolError, type PlatformTool, type ToolContext, type ToolOutcome } from "./types.ts";

export const MAX_TOOL_RESULT_CHARS = 20_000;
export const MAX_TOOL_CALLS_PER_RUN = 300;

const CALL_ID = /^[\s\S]{1,128}$/;

export type PlatformToolAccess =
  | RunnerAccess<PlatformToolResult>
  | { status: "bad-request"; error: string };

/** HTTP status for a platform tool request, and the body to send. */
export function toolResponse(result: PlatformToolAccess) {
  switch (result.status) {
    case "not-found":
      return Response.json({ error: "Run not found" }, { status: 404 });
    case "closed":
      return Response.json({ error: "Run is closed" }, { status: 410 });
    case "bad-request":
      return Response.json({ error: result.error }, { status: 400 });
    case "ok":
      return Response.json(result.value satisfies PlatformToolResult);
  }
}

/** A concurrent retry stored the result first; this transaction must roll back. */
class DuplicateCall extends Error {
  readonly result: PlatformToolResult;
  
  constructor(result: PlatformToolResult) {
    super("Duplicate tool call");
    this.result = result;
  }
}

export async function callPlatformTool(
  runId: string,
  token: string | null,
  name: string,
  body: unknown
): Promise<PlatformToolAccess> {
  // No transaction: the calling run's row must stay unlocked, so a tool that
  // cancels a subagent can lock the child run without deadlocking.
  const run = await authorize(null, runId, token);
  if (!run) return { status: "not-found" };
  if (run.status !== "queued" && run.status !== "running") return { status: "closed" };

  const spec = (run.assignment.tools ?? []).find((t) => t.name === name);
  const role = run.assignment.role ?? "manager";
  if (!spec) {
    return {
      status: "ok",
      value: { content: `Unknown tool "${name}".`, isError: true },
    };
  }
  const tool = toolFor(name, role);
  if (!tool) {
    return {
      status: "ok",
      value: { content: `The ${role} role can't call "${name}".`, isError: true },
    };
  }

  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    typeof (body as PlatformToolCall).callId !== "string" ||
    !CALL_ID.test((body as PlatformToolCall).callId) ||
    typeof (body as PlatformToolCall).input !== "object" ||
    (body as PlatformToolCall).input === null ||
    Array.isArray((body as PlatformToolCall).input)
  ) {
    return { status: "bad-request", error: "Body must be { callId, input }." };
  }
  const call = body as PlatformToolCall;

  // A retry of a call that already ran gets the stored result, without
  // executing anything again.
  const stored = await storedResult(runId, call.callId);
  if (stored) return { status: "ok", value: stored };

  const [session, subagent] = await Promise.all([
    db()
      .select({
        workspaceId: sessions.workspaceId,
        workspaceSlug: workspaces.slug,
        userId: sessions.userId,
      })
      .from(sessions)
      .leftJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
      .where(eq(sessions.id, run.sessionId))
      .then((rows) => rows[0]),
    db()
      .select()
      .from(subagents)
      .where(eq(subagents.runId, runId))
      .then((rows) => rows[0] ?? null),
  ]);
  if (!session) return { status: "not-found" };
  // The workspace's environment variable values, masked in stored tool calls
  // and their results.
  const envValues = await loadRunEnvValues(db(), run, session.workspaceId);
  const hasEnvValues = Object.keys(envValues).length > 0;
  const redactText = (text: string) => (hasEnvValues ? redactSecrets(text, envValues) ?? text : text);
  const redactInput = <T,>(value: T): T => (hasEnvValues ? redactSecretsIn(value, envValues) : value);

  const used = await db()
    .select({ callId: runToolCalls.callId })
    .from(runToolCalls)
    .where(eq(runToolCalls.runId, runId));
  if (used.length >= MAX_TOOL_CALLS_PER_RUN) {
    return {
      status: "ok",
      value: {
        content: `This run has used its ${MAX_TOOL_CALLS_PER_RUN} platform tool calls. Finish your reply.`,
        isError: true,
      },
    };
  }

  const parsed = tool.input.safeParse(call.input);
  if (!parsed.success) {
    return {
      status: "ok",
      value: { content: z.prettifyError(parsed.error), isError: true },
    };
  }

  const ctx: ToolContext = {
    run,
    sessionId: run.sessionId,
    userId: session.userId,
    // A director session may have no workspace anchor; director tools resolve
    // every workspace from their input, and knowledge treats empty as none.
    workspaceId: session.workspaceId ?? "",
    workspaceSlug: session.workspaceSlug ?? "",
    role,
    agent: { id: run.assignment.agent.id, name: run.assignment.agent.name },
    actor: {
      kind: "agent",
      agent: { id: run.assignment.agent.id, name: run.assignment.agent.name },
      runId: run.id,
      sessionId: run.sessionId,
    },
    subagent,
    waitMs: waitMsOf(call.waitMs),
  };

  const maxChars = tool.maxResultChars ?? MAX_TOOL_RESULT_CHARS;
  if (tool.remote) {
    return {
      status: "ok",
      value: await callRemoteTool(tool, ctx, parsed.data, call, maxChars, redactText, redactInput),
    };
  }
  try {
    const outcome = await db().transaction(async (tx) => {
      const returned = await tool.handler(ctx, parsed.data as never, tx, call.callId);
      const result: ToolOutcome =
        typeof returned === "string" ? { content: returned } : returned;
      const inserted = await tx
        .insert(runToolCalls)
        .values({
          runId,
          callId: call.callId,
          tool: name,
          input: stripNul(redactInput(call.input)),
          result: {
            content: stripNul(truncate(redactText(result.content), maxChars)),
            isError: false,
          },
        })
        .onConflictDoNothing()
        .returning({ result: runToolCalls.result });
      if (!inserted.length) {
        const [winner] = await tx
          .select({ result: runToolCalls.result })
          .from(runToolCalls)
          .where(and(eq(runToolCalls.runId, runId), eq(runToolCalls.callId, call.callId)));
        // Rolling back is what discards this attempt's writes.
        throw new DuplicateCall(winner?.result ?? { content: "The call already ran.", isError: false });
      }
      return result;
    });
    return {
      status: "ok",
      value: { content: stripNul(truncate(redactText(outcome.content), maxChars)), isError: false },
    };
  } catch (err) {
    if (err instanceof DuplicateCall) return { status: "ok", value: err.result };
    if (err instanceof TaskError || err instanceof SubagentError || err instanceof ToolError) {
      // A concurrent attempt of the same call may have committed while this
      // one waited, and its effects can make this one fail (e.g. the spawn
      // limit). The committed result is the call's real outcome.
      const committed = await storedResult(runId, call.callId);
      if (committed) return { status: "ok", value: committed };
      return { status: "ok", value: { content: redactText(err.message), isError: true } };
    }
    throw err;
  }
}

/**
 * Remote calls running in this process, by run and call id. The runner gives
 * up on a request after 15 s and sends it again with the same call id; the
 * retry waits for this promise instead of calling the other server again.
 */
const remoteCalls = new Map<string, Promise<PlatformToolResult>>();

/**
 * A `remote` tool: the handler talks to another
 * server, so it runs without a transaction (a database connection isn't held
 * while the other side thinks), at most once per call id in this process,
 * and its result is stored whether it failed or not. A retry that arrives
 * once it is stored gets the stored result, like every other tool.
 */
function callRemoteTool(
  tool: PlatformTool,
  ctx: ToolContext,
  input: unknown,
  call: PlatformToolCall,
  maxChars: number,
  redactText: (text: string) => string,
  redactInput: <T>(value: T) => T
): Promise<PlatformToolResult> {
  const runId = ctx.run.id;
  const key = `${runId}\n${call.callId}`;
  const running = remoteCalls.get(key);
  if (running) return running;
  const work = (async (): Promise<PlatformToolResult> => {
    // Stored while this request was checking the run: the call already ran.
    const stored = await storedResult(runId, call.callId);
    if (stored) return stored;
    let result: PlatformToolResult;
    try {
      // No transaction: the pool stands in for one, and remote handlers
      // don't rely on rolling back.
      const returned = await tool.handler(ctx, input as never, db() as unknown as Tx, call.callId);
      const content = typeof returned === "string" ? returned : returned.content;
      result = { content: stripNul(truncate(redactText(content), maxChars)), isError: false };
    } catch (err) {
      if (!(err instanceof ToolError || err instanceof TaskError || err instanceof SubagentError)) throw err;
      result = { content: stripNul(truncate(redactText(err.message), maxChars)), isError: true };
    }
    const [inserted] = await db()
      .insert(runToolCalls)
      .values({
        runId,
        callId: call.callId,
        tool: tool.name,
        input: stripNul(redactInput(call.input)),
        result,
      })
      .onConflictDoNothing()
      .returning({ result: runToolCalls.result });
    // Another process stored the call first (a retry that landed elsewhere).
    return inserted?.result ?? (await storedResult(runId, call.callId)) ?? result;
  })();
  // Set before anything is awaited, so a retry in this process always finds it.
  remoteCalls.set(key, work);
  void work.then(
    () => remoteCalls.delete(key),
    () => remoteCalls.delete(key)
  );
  return work;
}

/** A runner's `waitMs`, when it is a sane number of milliseconds; else null (15 s). */
function waitMsOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 1_000 && value <= 10 * 60_000
    ? Math.round(value)
    : null;
}

async function storedResult(runId: string, callId: string): Promise<PlatformToolResult | null> {
  const [stored] = await db()
    .select({ result: runToolCalls.result })
    .from(runToolCalls)
    .where(and(eq(runToolCalls.runId, runId), eq(runToolCalls.callId, callId)));
  return stored?.result ?? null;
}

function truncate(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}
