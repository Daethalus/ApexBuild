import { fileErrorResponse, serveFile } from "../../../../../../../server/files/http.ts";
import { fileForRun } from "../../../../../../../server/files/store.ts";
import { readRunToken } from "../../../../../../../server/runner-protocol.ts";
import { authorize, isActive } from "../../../../../../../server/runs.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Runner API: the content of one of the run's `assignment.files`, streamed or
 * redirected to a presigned URL like the browser route. Sandboxes need no
 * bucket credentials.
 *
 * 404: unknown run, wrong token, or a file the run wasn't given. 410: the run
 * already ended.
 */
export async function GET(
  request: Request,
  ctx: RouteContext<"/api/runner/runs/[id]/files/[fileId]">
) {
  const { id, fileId } = await ctx.params;
  const run = await authorize(null, id, readRunToken(request));
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  if (!isActive(run.status)) return Response.json({ error: "Run is closed" }, { status: 410 });
  const file = await fileForRun(run, fileId);
  if (!file) return Response.json({ error: "File not found" }, { status: 404 });
  try {
    return await serveFile(file, { download: true });
  } catch (err) {
    return fileErrorResponse(err);
  }
}
