// The old way to say `PATCH /api/sessions/:id` with `archived`. Goes when the web app no longer uses it.
import { withSession } from "../../../../../../../server/auth-guard.ts";
import { changeSession } from "../../../../../../../server/session-changes.ts";

export const POST = withSession((session) => changeSession(session, { archived: true }));
export const DELETE = withSession((session) => changeSession(session, { archived: false }));
