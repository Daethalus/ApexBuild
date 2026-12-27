import type { CreatePullRequestResponse, PullRequestTargetInput } from "@apex/protocol/sessions";

import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import {
  createSessionPullRequest,
  PullRequestError,
} from "../../../../../../../server/pull-requests.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Open the session's pull request on GitHub: its branch into its base branch,
 * titled with the session's title, through the GitHub API. The panel follows the `repository-updated` event;
 * the response carries the repository so the button can change at once.
 *
 * 201: opened (or already open). 400: nothing pushed, no repository, no
 * credential, or not a GitHub repository. 404: no such session.
 */
export const POST = withApi(
  async (
    request: Request,
    ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/pull-requests">
  ) => {
    const { workspace, id } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    const body = (await request.json().catch(() => ({}))) as PullRequestTargetInput;
    try {
      const repository = await createSessionPullRequest(id, workspaceId, user.id, {
        ...(typeof body.repositoryId === "string" && { repositoryId: body.repositoryId }),
      });
      return Response.json({ repository } satisfies CreatePullRequestResponse, {
        status: 201,
      });
    } catch (error) {
      if (error instanceof PullRequestError) {
        return Response.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
  }
);
