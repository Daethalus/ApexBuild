import type { DirectorSessionsResponse } from "@apex/protocol/director";
import {
  DEFAULT_SESSION_AUTONOMY,
  isSessionAutonomy,
  SESSION_AUTONOMY_LEVELS,
  type SessionAutonomy,
} from "@apex/protocol/sessions";

import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import {
  countOpenEscalations,
  createDirectorSession,
  DirectorError,
  getOrCreateDirector,
  listDirectorSessions,
  toDirectorSummary,
} from "../../../../server/director-store.ts";

// The old address of `/api/sessions` for director sessions. Goes when the web app no longer uses it.

/**
 * The user's director sessions, newest first, with the director (created on
 * first read) and the open escalations across their workspaces.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const [sessions, director, openEscalations] = await Promise.all([
    listDirectorSessions(user.id, new URL(request.url).searchParams.get("includeArchived") === "true"),
    getOrCreateDirector(user.id),
    countOpenEscalations(user.id),
  ]);
  return Response.json({
    sessions,
    director,
    openEscalations,
  } satisfies DirectorSessionsResponse);
});

/**
 * Create an empty director session, anchored to the user's first workspace when
 * they have one. Body: `{ autonomy?: SessionAutonomy }` (optional; defaults to
 * Ask first).
 * Returns `{ session: DirectorSessionSummary }` (201).
 */
export const POST = withApi(async (request: Request) => {
  const user = await requireUser();
  const body: unknown = await request.json().catch(() => null);
  let autonomy: SessionAutonomy = DEFAULT_SESSION_AUTONOMY;
  if (body !== null) {
    if (typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const value = (body as Record<string, unknown>).autonomy;
    if (value !== undefined) {
      if (!isSessionAutonomy(value)) {
        return Response.json(
          { error: `\`autonomy\` must be one of: ${SESSION_AUTONOMY_LEVELS.join(", ")}` },
          { status: 400 }
        );
      }
      autonomy = value;
    }
  }
  try {
    return Response.json(
      { session: toDirectorSummary(await createDirectorSession(user.id, autonomy)) },
      { status: 201 }
    );
  } catch (err) {
    if (err instanceof DirectorError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
});
