import { fileErrorResponse } from "../../../../../../server/files/http.ts";
import { uploadRequest, uploadRunFile } from "../../../../../../server/files/store.ts";
import { readRunToken } from "../../../../../../server/runner-protocol.ts";
import { authorize, isActive } from "../../../../../../server/runs.ts";
import type { UploadFileResponse } from "@apex/protocol/files";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Runner API: upload a file the agent sends (`send_file`) into the run's
 * session, like the user upload route. The runner then attaches it to its
 * reply with a `file-attached` event.
 *
 * 404: unknown run or wrong token. 410: the run already ended. 413: too large.
 * 429: the run already sent `MAX_FILES_PER_RUN` files. 503: no file storage.
 */
export async function POST(request: Request, ctx: RouteContext<"/api/runner/runs/[id]/files">) {
  const { id } = await ctx.params;
  const run = await authorize(null, id, readRunToken(request));
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  if (!isActive(run.status)) return Response.json({ error: "Run is closed" }, { status: 410 });
  try {
    const file = await uploadRunFile(run, uploadRequest(request));
    return Response.json({ file } satisfies UploadFileResponse, { status: 201 });
  } catch (err) {
    return fileErrorResponse(err);
  }
}
