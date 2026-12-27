import { callPlatformTool, toolResponse } from "../../../../../../../server/platform-tools/index.ts";
import { readRunToken } from "../../../../../../../server/runner-protocol.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Runner API: call one of the run's platform tools. The body is
 * `PlatformToolCall`; the response is `PlatformToolResult`. Tool-level
 * problems (bad input, unknown tool, permissions) are 200 with `isError`, so
 * the model sees them; only a bad body is a 400.
 *
 * 404: unknown run or wrong token. 410: the run already ended.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/runner/runs/[id]/tools/[name]">
) {
  const { id, name } = await ctx.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  return toolResponse(await callPlatformTool(id, readRunToken(request), name, body));
}
