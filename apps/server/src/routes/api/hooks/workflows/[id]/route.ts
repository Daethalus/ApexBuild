import { handleWorkflowWebhook } from "../../../../../server/workflow-triggers.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * Public webhook endpoint without the secret in the URL:
 * `POST /api/hooks/workflows/:id` with `Authorization: Bearer <secret>` (or
 * `X-Apex-Secret: <secret>`). Useful when URLs end up in logs.
 */
export async function POST(request: Request, ctx: RouteContext<"/api/hooks/workflows/[id]">) {
  const { id } = await ctx.params;
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : null;
  const secret = bearer || request.headers.get("x-apex-secret");
  return handleWorkflowWebhook(id, secret, request);
}
