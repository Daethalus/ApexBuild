import {
  type AccountSessionDetail,
  type AccountSessionPatch,
  isSessionAutonomy,
  SESSION_AUTONOMY_LEVELS,
} from "@apex/protocol/sessions";

import { ApiError, jsonBody, withSession } from "../../../../server/auth-guard.ts";
import { deleteSession, getSession, updateSession } from "../../../../server/sessions-store.ts";

/** Fetch one session with its messages, agent details and subagents. */
export const GET = withSession(async ({ id, user, workspace, workspaceId }) => {
  const session = await getSession(id, user.id, workspaceId);
  if (!session) throw new ApiError("Session not found", 404);
  return Response.json({ session: { ...session, workspace } satisfies AccountSessionDetail });
});

/** The one change a `PATCH` body makes, or a 400. */
function parsePatch(body: unknown): AccountSessionPatch {
  const fields = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const given = (["pinned", "archived", "autonomy"] as const).filter((key) => fields[key] !== undefined);
  const { pinned, archived, autonomy } = fields;
  if (given.length === 1) {
    if (typeof pinned === "boolean") return { pinned };
    if (typeof archived === "boolean") return { archived };
    if (isSessionAutonomy(autonomy)) return { autonomy };
    if (given[0] === "autonomy") {
      throw new ApiError(`\`autonomy\` must be one of: ${SESSION_AUTONOMY_LEVELS.join(", ")}`, 400);
    }
  }
  throw new ApiError("Expected one of: a boolean pinned or archived value, or an autonomy level", 400);
}

/**
 * Change one setting of a session: `AccountSessionPatch`. Archiving hides it
 * under Settings → Archived sessions and stops its runs; it can be undone.
 */
export const PATCH = withSession(async ({ id, user, workspaceId }, request) => {
  const change = parsePatch(await jsonBody(request));
  const result = await updateSession(id, user.id, workspaceId, change);
  if (result === "not-found") throw new ApiError("Session not found", 404);
  if (result === "no-autonomy") throw new ApiError("Only a director session has an autonomy level.", 409);
  if (result === "not-listed") {
    throw new ApiError(
      `Only chats and director sessions can be ${"pinned" in change ? "pinned" : "archived" in change ? "archived" : "changed"}.`,
      409
    );
  }
  return new Response(null, { status: 204 });
});

const READ_ONLY = {
  subagent: "Subagent sessions are read-only. Delete the manager session instead.",
  workflow: "This conversation belongs to a workflow's run, so it can't be deleted.",
  task: "This conversation belongs to a task. Delete the task instead.",
};

/**
 * Permanently remove a session, stopping its active run and closing its event
 * streams. The sidebar offers this as the second option, after archiving; it
 * is also how Settings → Archived sessions deletes a session for good.
 */
export const DELETE = withSession(async ({ id, user, workspaceId }) => {
  const result = await deleteSession(id, user.id, workspaceId);
  if (result === "not-found") throw new ApiError("Session not found", 404);
  if (result !== "deleted") throw new ApiError(READ_ONLY[result], 409);
  return new Response(null, { status: 204 });
});
