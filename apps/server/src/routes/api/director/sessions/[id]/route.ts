import { isSessionAutonomy, SESSION_AUTONOMY_LEVELS } from "@apex/protocol/sessions";

import { requireUser, withApi } from "../../../../../server/auth-guard.ts";
import {
  deleteDirectorSession,
  type DirectorSessionChange,
  getDirectorSession,
  updateDirectorSession,
} from "../../../../../server/director-store.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * One director session with its messages and cursor, resolved by owner and
 * `kind = 'director'`. Another account's session is a 404.
 */
export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/director/sessions/[id]">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    const session = await getDirectorSession(id, user.id);
    if (!session) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    return Response.json({ session });
  }
);

/** Delete a director session for good, stopping its active run. */
export const DELETE = withApi(
  async (_request: Request, ctx: RouteContext<"/api/director/sessions/[id]">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    if (!(await deleteDirectorSession(id, user.id))) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  }
);

/**
 * Change one setting of a director session: `{ pinned }`, `{ archived }` or
 * `{ autonomy }`. One field at a time.
 */
export const PATCH = withApi(
  async (request: Request, ctx: RouteContext<"/api/director/sessions/[id]">) => {
    const user = await requireUser();
    const { id } = await ctx.params;
    const body: unknown = await request.json().catch(() => null);
    const fields = typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
    const invalid = () =>
      Response.json(
        { error: "Expected one of: a boolean pinned or archived value, or an autonomy level" },
        { status: 400 }
      );
    if (!fields) return invalid();
    const given = (["pinned", "archived", "autonomy"] as const).filter(
      (key) => fields[key] !== undefined
    );
    if (given.length !== 1) return invalid();
    let change: DirectorSessionChange;
    if (given[0] === "pinned") {
      if (typeof fields.pinned !== "boolean") return invalid();
      change = { pinned: fields.pinned };
    } else if (given[0] === "archived") {
      if (typeof fields.archived !== "boolean") return invalid();
      change = { archived: fields.archived };
    } else {
      if (!isSessionAutonomy(fields.autonomy)) {
        return Response.json(
          { error: `\`autonomy\` must be one of: ${SESSION_AUTONOMY_LEVELS.join(", ")}` },
          { status: 400 }
        );
      }
      change = { autonomy: fields.autonomy };
    }
    if (!(await updateDirectorSession(id, user.id, change))) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  }
);
