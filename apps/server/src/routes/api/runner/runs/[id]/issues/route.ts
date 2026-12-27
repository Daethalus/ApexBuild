import { reportRunnerIssue } from "../../../../../../server/runs.ts";
import { readRunToken } from "../../../../../../server/runner-protocol.ts";
import { parseRunIssueReport } from "../../../../../../server/run-issues.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Runner API: something the runner noticed that the backend can't see, kept
 * as a run issue: the backend was unreachable for a
 * while, the runner gave up on it, the run was closed while the runner was
 * still working. Accepted after the run has closed too, since that is often
 * when the runner finds out. Requires the run token.
 *
 * 404: unknown run or wrong token (a requeued run's old runner has one).
 */
export async function POST(request: Request, ctx: RouteContext<"/api/runner/runs/[id]/issues">) {
  const { id } = await ctx.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const report = parseRunIssueReport(body);
  if (!report) {
    return Response.json(
      { error: "Body must be { kind, message, details? } with a snake_case kind." },
      { status: 400 }
    );
  }
  const result = await reportRunnerIssue(id, readRunToken(request), report);
  if (result.status === "not-found") {
    return Response.json({ error: "Run not found" }, { status: 404 });
  }
  return new Response(null, { status: 204 });
}
