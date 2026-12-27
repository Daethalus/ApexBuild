import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import { fileErrorResponse, serveFile } from "../../../../../../server/files/http.ts";
import { fileForUser } from "../../../../../../server/files/store.ts";

/**
 * A file's content, for the user whose session it is in. Images, PDFs and
 * plain text open in the browser; everything else (and `?download=1`)
 * downloads. With a bucket, this redirects to a short-lived presigned URL.
 *
 * 404: no such file, not the user's, or another workspace's.
 */
export const GET = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/files/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  const file = await fileForUser(id, user.id);
  if (!file || file.workspaceId !== workspaceId) {
    return Response.json({ error: "File not found" }, { status: 404 });
  }
  const download = new URL(request.url).searchParams.get("download") === "1";
  try {
    return await serveFile(file, { download });
  } catch (err) {
    return fileErrorResponse(err);
  }
});
