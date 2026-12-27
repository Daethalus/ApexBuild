import { requireUser, withApi } from "../../../../../server/auth-guard.ts";
import { requestDiscovery } from "../../../../../server/discoveries.ts";
import {
  deleteUserModelSecret,
  ModelSecretsError,
  setUserModelSecret,
} from "../../../../../server/model-secrets-store.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * Add or replace one of the signed-in user's model secrets: `{ value }`. The
 * response never contains the value. Every run of theirs that starts
 * afterwards uses it (chats, task sessions, subagents, the workflows they
 * execute, their director), and a model check is queued to update the model
 * pickers.
 */
export const PUT = withApi(
  async (request: Request, ctx: RouteContext<"/api/account/model-secrets/[name]">) => {
    const { name } = await ctx.params;
    const user = await requireUser();
    let input: unknown;
    try {
      input = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    try {
      const secret = await setUserModelSecret(user.id, name, input);
      await checkModels(user.id);
      return Response.json({ secret });
    } catch (error) {
      return errorResponse(error);
    }
  }
);

/** Remove one of the signed-in user's model secrets. */
export const DELETE = withApi(
  async (_request: Request, ctx: RouteContext<"/api/account/model-secrets/[name]">) => {
    const { name } = await ctx.params;
    const user = await requireUser();
    try {
      if (!(await deleteUserModelSecret(user.id, name))) {
        return Response.json({ error: "Model secret not set" }, { status: 404 });
      }
      await checkModels(user.id);
      return new Response(null, { status: 204 });
    } catch (error) {
      return errorResponse(error);
    }
  }
);

/**
 * The models the user can reach changed: queue a model check with their
 * secrets, so the pickers follow without waiting for a run. The secret is
 * saved either way.
 */
async function checkModels(userId: string) {
  try {
    await requestDiscovery({ userId, workspaceId: null }, "secrets");
  } catch (error) {
    console.error(`[model-secrets] Couldn't queue a model check for user ${userId}:`, error);
  }
}

function errorResponse(error: unknown) {
  if (error instanceof ModelSecretsError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}
