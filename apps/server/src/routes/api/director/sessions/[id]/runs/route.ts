import type { ChatRequest, RunInfo } from "@apex/protocol/sessions";

import { requireUser, withApi } from "../../../../../../server/auth-guard.ts";
import { DirectorError, startDirectorRun } from "../../../../../../server/director-store.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Send a message (or regenerate the last reply) in a director session.
 * Records the user's turn, queues a run with `role: "director"` and
 * `sandbox: false`, and returns 202. Progress arrives on the session's event
 * stream. Files are refused: a director has no filesystem.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/director/sessions/[id]/runs">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    let body: ChatRequest;
    try {
      body = (await request.json()) as ChatRequest;
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    try {
      const run = await startDirectorRun(id, body, user.id);
      return Response.json({ run } satisfies { run: RunInfo }, { status: 202 });
    } catch (err) {
      if (err instanceof DirectorError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }
);
