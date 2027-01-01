import { requireUser, withApi } from "../../../../../server/auth-guard.ts";
import { checkModels } from "../../../../../server/discoveries.ts";
import {
  deleteUserModelSecret,
  ModelSecretsError,
  updateUserModelSecret,
} from "../../../../../server/model-secrets-store.ts";
import type { RouteContext } from "../../../../../http/route.ts";

const NOT_FOUND = { error: "Model secret not found" };

/**
 * Change one of the signed-in user's model secrets: `{ value?, label?,
 * endpoint? }`. Another base URL needs the value again. The
 * response never contains the value. Runs that start afterwards use the new
 * value, and a model check is queued to update the model pickers.
 */
export const PATCH = withApi(
  async (request: Request, ctx: RouteContext<"/api/account/model-secrets/[id]">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    const input = await request.json().catch(() => null);
    try {
      const secret = await updateUserModelSecret(user.id, id, input);
      if (!secret) return Response.json(NOT_FOUND, { status: 404 });
      const { value, endpoint } = input as { value?: unknown; endpoint?: unknown };
      if (value !== undefined || endpoint !== undefined) await checkModels(user.id);
      return Response.json({ secret });
    } catch (error) {
      if (error instanceof ModelSecretsError) {
        return Response.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
  }
);

/** Remove one of the signed-in user's model secrets. */
export const DELETE = withApi(
  async (_request: Request, ctx: RouteContext<"/api/account/model-secrets/[id]">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    if (!(await deleteUserModelSecret(user.id, id))) return Response.json(NOT_FOUND, { status: 404 });
    await checkModels(user.id);
    return new Response(null, { status: 204 });
  }
);
