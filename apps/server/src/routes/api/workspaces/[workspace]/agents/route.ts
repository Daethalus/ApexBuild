import { isBrowserRequest, requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";

import { AgentError, createAgent, listAgents } from "../../../../../server/agents-store.ts";
import { isUuid } from "../../../../../server/db/index.ts";
import { workspaceRole } from "../../../../../server/workspaces-store.ts";
import type { AgentResponse, AgentsResponse, WorkspaceAgentRole } from "@apex/protocol/agents";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * List the signed-in member's agents. `?role=manager|worker`
 * narrows it to one role. `?owner=<user id>` lists another member's instead,
 * read-only: a workflow's editor shows its executor's agents.
 */
export const GET = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/agents">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    const params = new URL(request.url).searchParams;
    const role = params.get("role");
    if (role !== null && role !== "manager" && role !== "worker") {
      return Response.json({ error: "`role` must be manager or worker" }, { status: 400 });
    }
    const owner = params.get("owner") ?? user.id;
    if (owner !== user.id && (!isUuid(owner) || !(await workspaceRole(owner, workspaceId)))) {
      return Response.json({ error: "`owner` must be a member of this workspace" }, { status: 400 });
    }
    const agents = await listAgents(
      { workspaceId, userId: owner },
      (role as WorkspaceAgentRole | null) ?? undefined
    );
    return Response.json({ agents } satisfies AgentsResponse);
  });

/**
 * Register an agent of your own. Any member may: their agents run with their
 * own model secrets. Body: `CreateAgentRequest`; `fullAccess` only from a
 * browser session.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/agents">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    try {
      const agent = await createAgent(
        body,
        { workspaceId, userId: user.id },
        { browser: await isBrowserRequest(user) }
      );
      return Response.json({ agent } satisfies AgentResponse, { status: 201 });
    } catch (err) {
      if (err instanceof AgentError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  });
