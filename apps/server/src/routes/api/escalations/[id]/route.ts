import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { getEscalation, resolveEscalation } from "../../../../server/escalations-store.ts";
import type { Escalation } from "@apex/protocol/director";
import type { RouteContext } from "../../../../http/route.ts";

/**
 * Resolve or dismiss one escalation with a note. The
 * caller must be a member of its workspace — an admin, or the owner of the
 * session that had the problem (see `resolveEscalation`). A non-member gets
 * the same 404 as a missing id, so the endpoint confirms nothing.
 *
 * Body: `{ status: "resolved" | "dismissed", note?: string }`.
 */
export const PATCH = withApi(
  async (request: Request, ctx: RouteContext<"/api/escalations/[id]">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const status = (body as { status?: unknown } | null)?.status;
    if (status !== "resolved" && status !== "dismissed") {
      return Response.json(
        { error: "`status` must be resolved or dismissed" },
        { status: 400 }
      );
    }
    const note = (body as { note?: unknown } | null)?.note;
    if (note !== undefined && typeof note !== "string") {
      return Response.json({ error: "`note` must be a string" }, { status: 400 });
    }
    if (typeof note === "string" && note.length > 2_000) {
      return Response.json({ error: "`note` must be at most 2000 characters" }, { status: 400 });
    }

    const escalation = await resolveEscalation(user.id, id, status, note ?? "");
    if (escalation) return Response.json({ escalation } satisfies { escalation: Escalation });
    // A member who may not resolve this one sees the same 404 as a stranger.
    return Response.json({ error: "Escalation not found" }, { status: 404 });
  }
);

/** One escalation of the caller's workspaces, for the landing page's card. */
export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/escalations/[id]">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    const escalation = await getEscalation(user.id, id);
    return escalation
      ? Response.json({ escalation } satisfies { escalation: Escalation })
      : Response.json({ error: "Escalation not found" }, { status: 404 });
  }
);
