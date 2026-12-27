import { requireWorkspaceAdmin, withApi } from "../../../../../../../server/auth-guard.ts";
import {
  revokeWorkflowWebhookSecret,
  rotateWorkflowWebhookSecret,
} from "../../../../../../../server/workflow-triggers.ts";
import { WorkflowError } from "../../../../../../../server/workflow-store.ts";
import type { WorkflowWebhookSecretResponse } from "@apex/protocol/workflows";
import type { RouteContext } from "../../../../../../../http/route.ts";

const notFound = () => Response.json({ error: "Workflow not found" }, { status: 404 });

/**
 * Create (or replace) the workflow's webhook secret. Admins only. The secret
 * is returned **only** by this call: the database keeps a hash, so a lost
 * secret has to be rotated. The workflow's trigger must be `webhook`.
 */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]/webhook">) => {
    const { workspace, id } = await ctx.params;
    const { workspaceId } = await requireWorkspaceAdmin(workspace);
    try {
      const webhook = await rotateWorkflowWebhookSecret(id, workspaceId);
      return webhook
        ? Response.json({ webhook } satisfies WorkflowWebhookSecretResponse)
        : notFound();
    } catch (err) {
      if (err instanceof WorkflowError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }
);

/** Revoke the workflow's webhook secret, so its old link stops working. */
export const DELETE = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]/webhook">) => {
    const { workspace, id } = await ctx.params;
    const { workspaceId } = await requireWorkspaceAdmin(workspace);
    return (await revokeWorkflowWebhookSecret(id, workspaceId))
      ? new Response(null, { status: 204 })
      : notFound();
  }
);
