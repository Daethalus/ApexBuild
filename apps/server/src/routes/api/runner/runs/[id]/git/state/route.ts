import { recordGitState } from "../../../../../../../server/git-store.ts";
import { parseGitStateReport, readRunToken } from "../../../../../../../server/runner-protocol.ts";
import { authorize, isActive } from "../../../../../../../server/runs.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Runner API: remember the repositories and branches a session works on, so
 * the next run clones them again. Unknown repository names are skipped; a
 * null `pushedSha` keeps the stored value.
 *
 * 404: unknown run or wrong token. 410: the run already ended.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/runner/runs/[id]/git/state">
) {
  const { id } = await ctx.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const report = parseGitStateReport(body);
  if (!report) {
    return Response.json({ error: "Invalid git state report" }, { status: 400 });
  }
  const run = await authorize(null, id, readRunToken(request));
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  if (!isActive(run.status)) return Response.json({ error: "Run is closed" }, { status: 410 });
  await recordGitState(run, report);
  return new Response(null, { status: 204 });
}
