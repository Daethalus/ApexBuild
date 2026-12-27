import type { BulkSessionsRequest, BulkSessionsResponse } from "@apex/protocol/sessions";

import { ApiError, jsonBody, requireUser, requireWorkspace, withApi } from "../../../../server/auth-guard.ts";
import { changeSessions } from "../../../../server/sessions-store.ts";

/** The most sessions one request may change; the client sends selections in chunks. */
const MAX_BULK_SESSIONS = 500;

/**
 * Archive or permanently delete many sessions at once, for the all-sessions
 * screen's selection. Body: `BulkSessionsRequest`. Archiving only hides the
 * sessions — Settings → Archived sessions restores them — while deleting
 * removes their messages, files and runs for good. Someone else's session, one
 * that no longer exists, or one that is in no list changes nothing; `count`
 * says how many did change.
 */
export const POST = withApi(
  // The old route under a workspace is this one, for that workspace's chats.
  async (request: Request, ctx: { params: Promise<{ workspace?: string }> }) => {
    const { workspace } = await ctx.params;
    const within = workspace === undefined ? undefined : (await requireWorkspace(workspace)).workspaceId;
    const user = await requireUser();
    const body = await jsonBody(request);
    if (!body || typeof body !== "object") throw new ApiError("Invalid JSON body", 400);
    const { action, ids } = body as Partial<BulkSessionsRequest>;
    if (action !== "archive" && action !== "delete") {
      throw new ApiError('`action` must be "archive" or "delete"', 400);
    }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      throw new ApiError("`ids` must be an array of strings", 400);
    }
    if (new Set(ids).size > MAX_BULK_SESSIONS) {
      throw new ApiError(`At most ${MAX_BULK_SESSIONS} sessions can be changed at once.`, 400);
    }
    return Response.json({
      count: await changeSessions(action, ids, user.id, within),
    } satisfies BulkSessionsResponse);
  }
);
