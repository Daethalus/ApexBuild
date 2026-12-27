import { setTasksArchived, TaskError } from "../../../../../../server/tasks-store.ts";
import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import type { ArchiveTasksResponse } from "@apex/protocol/tasks";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Archive (or restore) many tasks at once: the board's per-column "Archive
 * all" (and "Restore all"). Body: `ArchiveTasksRequest`, whose `ids` are the
 * tasks a column shows, filters included. Archiving only hides tasks from the
 * board: nothing is deleted, and a task's session and runs are left alone.
 * Returns `ArchiveTasksResponse`, the number of tasks that changed.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks/archive">) => {
    const { workspace } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    try {
      const count = await setTasksArchived(workspaceId, body);
      const response: ArchiveTasksResponse = { count };
      return Response.json(response);
    } catch (err) {
      if (err instanceof TaskError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  });
