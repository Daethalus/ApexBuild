import { fileErrorResponse } from "../../../../../../server/files/http.ts";
import { uploadRequest } from "../../../../../../server/files/store.ts";
import { readRunToken } from "../../../../../../server/runner-protocol.ts";
import { authorize, isActive } from "../../../../../../server/runs.ts";
import { saveRunTranscript, serveRunTranscript } from "../../../../../../server/transcripts.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Runner API: the runtime transcript the run continues (its assignment's
 * `resume`, gzip), streamed like the run's files.
 *
 * 404: unknown run, wrong token, or no transcript to continue. 410: the run
 * already ended.
 */
export async function GET(request: Request, ctx: RouteContext<"/api/runner/runs/[id]/transcript">) {
  const { id } = await ctx.params;
  const run = await authorize(null, id, readRunToken(request));
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  if (!isActive(run.status)) return Response.json({ error: "Run is closed" }, { status: 410 });
  try {
    return await serveRunTranscript(run);
  } catch (err) {
    return fileErrorResponse(err);
  }
}

/**
 * Runner API: save the run's own transcript (gzip body, `?runtime=<id>` of
 * the runtime that wrote it, `&secret=<id>` of the model secret it signed in
 * with, if one was chosen), replacing what it saved before. The runner
 * saves it while the run goes and once more before `run-finished`.
 *
 * 404: unknown run or wrong token. 410: the run already ended. 413: larger
 * than `MAX_TRANSCRIPT_BYTES`. 503: no file storage.
 */
export async function PUT(request: Request, ctx: RouteContext<"/api/runner/runs/[id]/transcript">) {
  const { id } = await ctx.params;
  const run = await authorize(null, id, readRunToken(request));
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  if (!isActive(run.status)) return Response.json({ error: "Run is closed" }, { status: 410 });
  try {
    const query = new URL(request.url).searchParams;
    await saveRunTranscript(
      run,
      { runtime: query.get("runtime"), secretId: query.get("secret") },
      uploadRequest(request)
    );
    return new Response(null, { status: 204 });
  } catch (err) {
    return fileErrorResponse(err);
  }
}
