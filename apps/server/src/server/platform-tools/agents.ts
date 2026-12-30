// Delegation tools: the worker agents of the session's user and the manager's
// own subagents, and the workers (machines) those can run on. Only manager runs receive these tools (see `registry.ts`).
// A manager delegates to its user's workers only: they run with that user's
// model secrets.
import { sessionHref } from "../../lib/workspaces/links.ts";
import { agentLimits } from "../agent-limits.ts";
import { listAgents } from "../agents-store.ts";
import type { Tx } from "../db/index.ts";
import {
  cancelSubagentInTx,
  findSubagent,
  listSubagentsFor,
  MAX_SUBAGENT_ATTEMPTS,
  retryBlocker,
  retrySubagent,
  spawnSubagents,
  subagentPlaces,
  subagentView,
} from "../subagents.ts";
import { listWorkersForManager } from "../workspace-workers.ts";
import { ToolError, type ToolContext } from "./types.ts";

type SpawnInput = {
  subagents: {
    agent: string;
    title: string;
    prompt: string;
    task?: number | string;
    files?: string[];
    worker?: string;
  }[];
};

type ListSubagentsInput = { status?: "active" | "finished" | "all" };

type SubagentIdInput = { id: string };

type RetryInput = { id: string; note?: string; agent?: string; worker?: string };

export const agentTools = {
  async listAgents(ctx: ToolContext) {
    if (!ctx.userId) {
      return JSON.stringify({
        agents: [],
        note: "This conversation belongs to no member any more, so it has no worker agents to delegate to.",
      });
    }
    const agents = await listAgents({ workspaceId: ctx.workspaceId, userId: ctx.userId }, "worker");
    const limits = await agentLimits(ctx.userId, agents);
    return JSON.stringify({
      agents: agents.map((agent) => {
        const first = agent.runtimes[0];
        return {
          id: agent.id,
          name: agent.name,
          description: agent.description,
          model: first?.model ?? null,
          runtime: first?.runtime ?? null,
          available: !agent.issues.some((issue) => issue.level === "error"),
          // The plan its model bills: `null` when nothing is known about it.
          limits: limits.get(agent.id) ?? null,
        };
      }),
    });
  },

  async listWorkers(ctx: ToolContext, _input: Record<string, never>, tx: Tx) {
    return JSON.stringify(await listWorkersForManager(tx, ctx.workspaceId, ctx.run.workerId));
  },

  async spawnSubagents(ctx: ToolContext, input: SpawnInput, tx: Tx) {
    return spawnSubagents(tx, ctx, input);
  },

  async listSubagents(ctx: ToolContext, input: ListSubagentsInput, tx: Tx) {
    const rows = await listSubagentsFor(tx, ctx.sessionId, input.status ?? "all");
    return JSON.stringify({
      subagents: rows.map(({ row, taskNumber, place }) => ({
        id: row.id,
        agent: row.agentName,
        title: row.title,
        status: row.status,
        attempts: row.attempts,
        step: row.step,
        ...place,
        task: row.taskId && taskNumber != null ? { id: row.taskId, number: taskNumber } : null,
        batchId: row.batchId,
        delivered: row.delivery === "delivered",
      })),
    });
  },

  async getSubagent(ctx: ToolContext, input: SubagentIdInput, tx: Tx) {
    const row = await findSubagent(tx, ctx.sessionId, input.id);
    if (!row) throw new ToolError("No such subagent in this session. Use list_subagents for the ids.");
    const view = await subagentView(tx, row);
    const finished = row.status !== "queued" && row.status !== "running";
    return JSON.stringify({
      ...view,
      ...(await subagentPlaces(tx, [row])).get(row.id),
      prompt: row.prompt,
      result: finished ? row.result : null,
      error: row.error,
      maxAttempts: MAX_SUBAGENT_ATTEMPTS,
      // Whether retry_subagent would take it, and why not.
      ...(row.status === "failed" && {
        retry: retryBlocker(row) ?? "retry_subagent can run it again.",
      }),
      transcript: sessionHref(row.sessionId),
    });
  },

  async cancelSubagent(ctx: ToolContext, input: SubagentIdInput, tx: Tx) {
    // In the tool's transaction, so the cancel commits with the call's record.
    const title = await cancelSubagentInTx(tx, ctx.sessionId, input.id, ctx.workspaceId);
    if (!title) throw new ToolError("No such subagent in this session. Use list_subagents for the ids.");
    return `Cancel requested for ${title}.`;
  },

  async retrySubagent(ctx: ToolContext, input: RetryInput, tx: Tx) {
    return retrySubagent(tx, ctx, input);
  },
};
