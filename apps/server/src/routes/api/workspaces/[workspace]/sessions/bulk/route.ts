import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import { archiveSessions, deleteSessions } from "../../../../../../server/sessions-store.ts";
import type { BulkSessionsRequest, BulkSessionsResponse } from "@apex/protocol/sessions";
import type { RouteContext } from "../../../../../../http/route.ts";

/** The most sessions one request may change; the client sends selections in chunks. */
const MAX_BULK_SESSIONS = 500;

/**
 * Archive or permanently delete many sessions at once, for the all-sessions
 * screen's selection. Body: `BulkSessionsRequest`. Archiving only hides the
 * sessions — Settings → Archived sessions restores them — while deleting
 * removes their messages, files and runs for good. A session of another
 * workspace, one that no longer exists, or one that isn't a chat changes
 * nothing; `count` says how many did change.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/bulk">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    if (!body || typeof body !== "object") {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const { action, ids } = body as Partial<BulkSessionsRequest>;
    if (action !== "archive" && action !== "delete") {
      return Response.json(
        { error: '`action` must be "archive" or "delete"' },
        { status: 400 }
      );
    }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      return Response.json({ error: "`ids` must be an array of strings" }, { status: 400 });
    }
    const unique = [...new Set(ids)];
    if (unique.length > MAX_BULK_SESSIONS) {
      return Response.json(
        { error: `At most ${MAX_BULK_SESSIONS} sessions can be changed at once.` },
        { status: 400 }
      );
    }

    const count =
      action === "archive"
        ? await archiveSessions(unique, user.id, workspaceId)
        : await deleteSessions(unique, user.id, workspaceId);
    const response: BulkSessionsResponse = { count };
    return Response.json(response);
  }
);
