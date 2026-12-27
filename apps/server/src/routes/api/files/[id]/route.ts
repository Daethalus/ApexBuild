import { ApiError, requireUser, withApi } from "../../../../server/auth-guard.ts";
import { fileErrorResponse, serveFile } from "../../../../server/files/http.ts";
import { fileForUser } from "../../../../server/files/store.ts";

/**
 * A file's content, for the user whose session it is in. Images, PDFs and
 * plain text open in the browser; everything else (and `?download=1`)
 * downloads.
 *
 * 404: no such file, or not one the user may read.
 */
export const GET = withApi(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const user = await requireUser();
  const file = await fileForUser(id, user.id);
  if (!file) throw new ApiError("File not found", 404);
  const download = new URL(request.url).searchParams.get("download") === "1";
  try {
    return await serveFile(file, { download });
  } catch (err) {
    return fileErrorResponse(err);
  }
});
