// Shared shapes for the platform tools. Handlers get a `ToolContext` that is
// built from the calling run only: the workspace, role, actor and subagent
// never come from tool input.
import type { AccessLevel } from "@apex/protocol/access";
import type { AgentRole } from "@apex/protocol/agents";
import type { TaskActor, TaskAgentRef } from "@apex/protocol/tasks";
import type { PlatformToolName } from "@apex/protocol/tools";
import type { PlatformToolResult } from "@apex/protocol/runner";
import type { ZodObject, ZodRawShape } from "zod";

import type { Tx } from "../db/index.ts";
import type { RunRow, SubagentRow } from "../db/schema.ts";

export type ToolContext = {
  /** The calling run (unlocked snapshot). */
  run: RunRow;
  sessionId: string;
  /** The user the session belongs to: a director acts as this account. */
  userId: string | null;
  /**
   * The run's workspace. Empty for an account-level (director) session with
   * no workspace anchor; only director tools may see that.
   */
  workspaceId: string;
  /**
   * The workspace's URL slug: the `/{slug}` in every workspace URL. Empty for
   * an account-level (director) session with no workspace anchor.
   */
  workspaceSlug: string;
  role: AgentRole;
  agent: TaskAgentRef;
  actor: TaskActor;
  /** Set for a subagent's run. */
  subagent: SubagentRow | null;
  /**
   * How long the runner's attempt waits for this call (`PlatformToolCall.waitMs`),
   * or null for an older runner, which waits 15 s. A `remote` tool fits its
   * work in it.
   */
  waitMs: number | null;
};

/** The text the model reads, when a handler returns more than a string. */
export type ToolOutcome = {
  content: string;
};

export type PlatformTool<S extends ZodObject<ZodRawShape> = ZodObject<ZodRawShape>> = {
  /** A registered tool, or a connector's tool (`<slug>__<tool>`). */
  name: PlatformToolName | `${string}__${string}`;
  description: string;
  input: S;
  roles: AgentRole[];
  /** Who the tool is for: workspace agents, or the account's director. */
  level?: AccessLevel;
  /** The most characters of the result the model reads. Default `MAX_TOOL_RESULT_CHARS`. */
  maxResultChars?: number;
  /**
   * The handler calls another server (a connector's, GitHub). It runs outside a transaction (its `tx` is
   * `db()`, so it must not rely on rolling back), a retry of the same call
   * waits for the first one instead of running again, and its result, error
   * or not, is stored, so the other server is called once per call.
   */
  remote?: boolean;
  /**
   * The handler goes through stores that open their own transactions, which
   * can't happen inside the call's. It runs like a `remote` one; its `tx` is
   * `db()`. Every handler that writes through anything but its `tx` needs it.
   */
  ownTransactions?: boolean;
  /**
   * The tool belongs to a connection the workspace makes in its settings: `toolSpecsFor` leaves
   * it out, and only the runs of a connected workspace get its spec
   * (`connectorToolSpecsFor`).
   */
  connection?: "connectors";
  /** Returns the text the model reads; JSON for data, one line for acks. */
  handler(ctx: ToolContext, input: never, tx: Tx, callId: string): Promise<string | ToolOutcome>;
};

/** A tool-level problem: returned to the model as `isError`, never an HTTP error. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export type ToolResult = PlatformToolResult;
