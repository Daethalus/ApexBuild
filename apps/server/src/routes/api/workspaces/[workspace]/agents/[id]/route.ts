import { AgentError, deleteAgent, getAgent, updateAgent } from "../../../../../../server/agents-store.ts";
import { isBrowserRequest, requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import type { AgentResponse } from "@apex/protocol/agents";
import type { RouteContext } from "../../../../../../http/route.ts";

// One of the signed-in member's agents. Another
// member's agent is "not found": nobody reads or changes agents they don't own.

const notFound = () => Response.json({ error: "Agent not found" }, { status: 404 });

export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/agents/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  const agent = await getAgent(id, { workspaceId, userId: user.id });
  return agent ? Response.json({ agent } satisfies AgentResponse) : notFound();
});

/**
 * Change one of your agents. Body: `UpdateAgentRequest` (only the fields to
 * change). One with full access can be changed only from a browser session.
 */
export const PATCH = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/agents/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const agent = await updateAgent(
      id,
      body,
      { workspaceId, userId: user.id },
      { browser: await isBrowserRequest(user) }
    );
    return agent ? Response.json({ agent } satisfies AgentResponse) : notFound();
  } catch (err) {
    if (err instanceof AgentError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
});

/** Remove one of your agents. Runs already started with it are not affected. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/agents/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  return (await deleteAgent(id, { workspaceId, userId: user.id }))
    ? new Response(null, { status: 204 })
    : notFound();
});
