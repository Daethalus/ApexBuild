// The answer of the routes that change one setting of a session: `PATCH
// /api/sessions/:id`, and the old `/archive` and `/pin`.
import type { AccountSessionPatch } from "@apex/protocol/sessions";

import { ApiError, type SessionAccess } from "./auth-guard.ts";
import { updateSession } from "./sessions-store.ts";

/** Change the session and answer 204, or say why it can't be. */
export async function changeSession(
  { id, user, workspaceId }: SessionAccess,
  change: AccountSessionPatch
): Promise<Response> {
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
}
