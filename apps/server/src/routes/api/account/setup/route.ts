import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { finishSetup } from "../../../../server/auth-store.ts";

/** The signed-in user is done with the welcome setup: signing in opens the dashboard from now on. */
export const POST = withApi(async () => {
  await finishSetup((await requireUser()).id);
  return new Response(null, { status: 204 });
});
