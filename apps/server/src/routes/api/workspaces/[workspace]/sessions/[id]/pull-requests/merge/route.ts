import type {
  MergePullRequestResponse,
  PullRequestTargetInput,
} from "@apex/protocol/sessions";

import { requireWorkspace, withApi } from "../../../../../../../../server/auth-guard.ts";
import {
  mergeSessionPullRequest,
  PullRequestError,
} from "../../../../../../../../server/pull-requests.ts";
import type { RouteContext } from "../../../../../../../../http/route.ts";

/**
 * Merge the session's pull request through the GitHub API. When the branches conflict, a subagent of this
 * session is started to resolve them and push the branch; the answer says so
 * (`conflict: true`, `subagent`), and merging again when it finishes completes
 * the merge.
 *
 * 200: merged, or the conflict fix started. 400: no pull request yet. 404: no
 * such session. 409: GitHub refuses (closed, a rule or check blocks it).
 */
export const POST = withApi(
  async (
    request: Request,
    ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/pull-requests/merge">
  ) => {
    const { workspace, id } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    const body = (await request.json().catch(() => ({}))) as PullRequestTargetInput;
    try {
      const result = await mergeSessionPullRequest(id, workspaceId, user.id, {
        ...(typeof body.repositoryId === "string" && { repositoryId: body.repositoryId }),
      });
      return Response.json(result satisfies MergePullRequestResponse);
    } catch (error) {
      if (error instanceof PullRequestError) {
        return Response.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
  }
);
