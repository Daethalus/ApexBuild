import type {
  MergePullRequestResponse,
  PullRequestTargetInput,
} from "@apex/protocol/sessions";

import { ApiError, refuseDirector, withSession } from "../../../../../../server/auth-guard.ts";
import {
  mergeSessionPullRequest,
  PullRequestError,
} from "../../../../../../server/pull-requests.ts";

/**
 * Merge the session's pull request through the GitHub API. When the branches conflict, a subagent of this
 * session is started to resolve them and push the branch; the answer says so
 * (`conflict: true`, `subagent`), and merging again when it finishes completes
 * the merge.
 *
 * 200: merged, or the conflict fix started. 400: no pull request yet. 404: no
 * such session. 409: GitHub refuses (closed, a rule or check blocks it).
 */
export const POST = withSession(async (session, request) => {
  refuseDirector(session, "The director has no repositories.");
  const { id, user, workspaceId } = session;
  if (!workspaceId) throw new ApiError("Session not found", 404);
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
});
