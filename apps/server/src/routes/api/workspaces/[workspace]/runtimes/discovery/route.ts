import { latestDiscovery, requestDiscovery } from "../../../../../../server/discoveries.ts";
import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import type { ModelDiscoveryResponse } from "@apex/protocol/agents";
import type { RouteContext } from "../../../../../../http/route.ts";

/** The signed-in member's latest model check (they run with their own model secrets). */
export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/runtimes/discovery">) => {
    const { workspace } = await ctx.params;
    const { user } = await requireWorkspace(workspace);
    return Response.json({
      discovery: await latestDiscovery(user.id),
    } satisfies ModelDiscoveryResponse);
  });

/**
 * Ask for a model check: a short sandbox that reports the models its runtimes
 * offer with the signed-in member's model secrets.
 * `{ force: true }` queues one unless one is already waiting; without it, one
 * is queued only when the catalog needs it (model pickers send this when they
 * open). Responds with the member's latest check.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/runtimes/discovery">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    let body: unknown = {};
    try {
      const text = await request.text();
      if (text.trim()) body = JSON.parse(text);
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const force = typeof body === "object" && body !== null && (body as { force?: unknown }).force === true;
    return Response.json({
      discovery: await requestDiscovery({ userId: user.id, workspaceId }, force ? "manual" : "auto"),
    } satisfies ModelDiscoveryResponse);
  });
