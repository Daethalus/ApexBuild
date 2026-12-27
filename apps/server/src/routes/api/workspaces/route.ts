import {
  createWorkspace,
  listWorkspaces,
  WorkspaceError,
} from "../../../server/workspaces-store.ts";
import { requireUser, withApi } from "../../../server/auth-guard.ts";

/** The workspaces the signed-in user can open. No workspace is "selected":
 * the browser's URL says which one is in use. */
export const GET = withApi(async () => {
  const user = await requireUser();
  return Response.json({ workspaces: await listWorkspaces(user.id) });
});

/** Create a workspace in one of the user's organizations (`organizationId`, default their own). */
export const POST = withApi(async (request: Request) => {
  const user = await requireUser();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    return Response.json({ workspace: await createWorkspace(user.id, body) }, { status: 201 });
  } catch (error) {
    if (error instanceof WorkspaceError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
