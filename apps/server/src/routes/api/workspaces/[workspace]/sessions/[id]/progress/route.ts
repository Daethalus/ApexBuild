import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import {
  DEFAULT_PROGRESS_LIMIT,
  getSessionProgress,
  MAX_PROGRESS_LIMIT,
  SessionProgressQueryError,
} from "../../../../../../../server/session-progress.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * A session's lightweight progress view: run status, real last activity and
 * current activity, the last `limit` tool calls (default 10) with truncated
 * results, tool-call and commit counts, the latest test result, and (with
 * `since`) only the activity after a cursor or ISO time.
 */
export const GET = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/progress">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);

  const params = new URL(request.url).searchParams;
  const rawLimit = params.get("limit");
  let limit = DEFAULT_PROGRESS_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MAX_PROGRESS_LIMIT) {
      return Response.json(
        { error: `\`limit\` must be a whole number from 1 to ${MAX_PROGRESS_LIMIT}.` },
        { status: 400 }
      );
    }
    limit = Number(rawLimit);
  }

  try {
    const progress = await getSessionProgress(id, user.id, workspaceId, {
      limit,
      ...(params.get("since") !== null && { since: params.get("since")! }),
    });
    if (!progress) return Response.json({ error: "Session not found" }, { status: 404 });
    return Response.json({ progress });
  } catch (error) {
    if (error instanceof SessionProgressQueryError) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
});
