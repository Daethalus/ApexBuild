import type { AccountTasksResponse } from "@apex/protocol/tasks";

import { ApiError, requireUser, withApi } from "../../../server/auth-guard.ts";
import { listAccountTasks } from "../../../server/task-sessions.ts";
import { isTaskArchiveFilter } from "../../../server/tasks-store.ts";

/**
 * The tasks assigned to the caller in every workspace they can open, by last
 * change: `AccountTasksResponse`. `?archived=` is the board's.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const archived = new URL(request.url).searchParams.get("archived") ?? "exclude";
  if (!isTaskArchiveFilter(archived)) {
    throw new ApiError("`archived` must be `exclude`, `include` or `only`", 400);
  }
  return Response.json((await listAccountTasks(user.id, { archived })) satisfies AccountTasksResponse);
});
