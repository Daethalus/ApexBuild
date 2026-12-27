import { handleWorkflowWebhook } from "../../../../../../server/workflow-triggers.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Public webhook endpoint: `POST /api/hooks/workflows/:id/:secret`.
 *
 * Unauthenticated by design — the secret in the path is the credential. The
 * call starts a run of the workflow and answers 202 with it. Bodies are read
 * up to `MAX_WEBHOOK_BODY_CHARS`; JSON is parsed when it looks like JSON.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/hooks/workflows/[id]/[secret]">
) {
  const { id, secret } = await ctx.params;
  return handleWorkflowWebhook(id, secret, request);
}
