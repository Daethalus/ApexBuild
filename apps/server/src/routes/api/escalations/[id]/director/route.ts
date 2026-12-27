import type { Escalation } from "@apex/protocol/director";

import { requireUser, withApi } from "../../../../../server/auth-guard.ts";
import { handOffEscalation } from "../../../../../server/escalation-handoff.ts";
import { escalationBrief, getEscalation } from "../../../../../server/escalations-store.ts";
import { compareWorkers } from "../../../../../server/worker-comparison.ts";

/**
 * Hand one escalation to the signed-in user's director:
 * create a director session, make the escalation its first turn and record the
 * handoff. Idempotent while the attached session still exists.
 *
 * Returns `{ escalation, handoff }`; `handoff` is null when the escalation was
 * already attached to a session that exists.
 */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/escalations/[id]/director">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    const escalation = await getEscalation(user.id, id);
    if (!escalation) {
      return Response.json({ error: "Escalation not found" }, { status: 404 });
    }
    try {
      const handoff = await handOffEscalation(user.id, {
        escalationId: escalation.id,
        brief: escalationBrief(
          escalation,
          await compareWorkers(user.id, new Date(escalation.updatedAt))
        ),
        directorSessionId: escalation.directorSessionId,
      });
      const updated = (await getEscalation(user.id, id)) ?? escalation;
      return Response.json({
        escalation: updated satisfies Escalation,
        handoff,
      });
    } catch (err) {
      // DirectorError carries the status: no runnable chain (409), or a bad
      // request. Everything else is a real failure.
      if (typeof err === "object" && err !== null && "status" in err) {
        const status = (err as { status: unknown }).status;
        if (typeof status === "number" && status >= 400 && status < 500) {
          return Response.json(
            { error: err instanceof Error ? err.message : "The director can't take this escalation." },
            { status }
          );
        }
      }
      throw err;
    }
  }
);
