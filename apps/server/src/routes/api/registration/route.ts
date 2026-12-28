import { requireServerAdmin, withApi } from "../../../server/auth-guard.ts";
import { registrationOpen, setRegistrationOpen } from "../../../server/registration.ts";

/** Open or close sign-up: `{ registrationOpen: boolean }`, answered with the new state. Server admins only. */
export const PATCH = withApi(async (request: Request) => {
  await requireServerAdmin();
  const body = (await request.json().catch(() => null)) as { registrationOpen?: unknown } | null;
  if (typeof body?.registrationOpen !== "boolean") {
    return Response.json({ error: "`registrationOpen` must be true or false" }, { status: 400 });
  }
  await setRegistrationOpen(body.registrationOpen);
  return Response.json({ registrationOpen: await registrationOpen() });
});
