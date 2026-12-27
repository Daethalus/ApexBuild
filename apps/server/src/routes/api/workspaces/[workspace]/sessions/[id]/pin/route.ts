// The old way to say `PATCH /api/sessions/:id` with `pinned`. Goes when the web app no longer uses it.
import { withSession } from "../../../../../../../server/auth-guard.ts";
import { changeSession } from "../../../../../../../server/session-changes.ts";

export const POST = withSession((session) => changeSession(session, { pinned: true }));
export const DELETE = withSession((session) => changeSession(session, { pinned: false }));
