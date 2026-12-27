import { isDiscoveryId, reportDiscoveryModels } from "../../../../../../server/discoveries.ts";
import { reportRuntimeModels } from "../../../../../../server/runs.ts";
import { parseRuntimeModelsReport, readRunToken } from "../../../../../../server/runner-protocol.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Runner API: report the models each runtime offers. A run's runner calls it
 * at startup and then every minute; a model check's once, which ends the
 * check. Requires the run token.
 *
 * 404: unknown run or wrong token. 410: the run already ended.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/runner/runs/[id]/runtimes">
) {
  const { id } = await ctx.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const report = parseRuntimeModelsReport(body);
  if (!report) {
    return Response.json({ error: "Invalid runtime model report" }, { status: 400 });
  }

  const token = readRunToken(request);
  const result = isDiscoveryId(id)
    ? await reportDiscoveryModels(id, token, report)
    : await reportRuntimeModels(id, token, report);
  switch (result.status) {
    case "not-found":
      return Response.json({ error: "Run not found" }, { status: 404 });
    case "closed":
      return Response.json({ error: "Run is closed" }, { status: 410 });
    case "ok":
      return new Response(null, { status: 204 });
  }
}
