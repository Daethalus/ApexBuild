import { ApiError, requireUser, requireWorkspace, withApi } from "../../../../server/auth-guard.ts";
import { fileErrorResponse, serveFile } from "../../../../server/files/http.ts";
import { fileForUser } from "../../../../server/files/store.ts";

/**
 * A file's content, for the user whose session it is in. Images, PDFs and
 * plain text open in the browser; everything else (and `?download=1`)
 * downloads.
 *
 * 404: no such file, or not one the user may read.
 */
export const GET = withApi(async (request: Request, ctx: { params: Promise<{ id: string; workspace?: string }> }) => {
  const { id, workspace } = await ctx.params;
  // The old route names the workspace too.
  const within = workspace === undefined ? undefined : (await requireWorkspace(workspace)).workspaceId;
  const user = await requireUser();
  const file = await fileForUser(id, user.id);
  if (!file || (within && file.workspaceId !== within)) throw new ApiError("File not found", 404);
  const download = new URL(request.url).searchParams.get("download") === "1";
  try {
    return await serveFile(file, { download });
  } catch (err) {
    return fileErrorResponse(err);
  }
});
