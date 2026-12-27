import type {
  CreateRegistrationInviteResponse,
  RegistrationInvitesResponse,
} from "../../../../lib/auth/types.ts";
import { requireServerAdmin, withApi } from "../../../../server/auth-guard.ts";
import { registrationOpen } from "../../../../server/registration.ts";
import {
  createRegistrationInvite,
  listRegistrationInvites,
  RegistrationInviteError,
} from "../../../../server/registration-invites-store.ts";

/**
 * The server's registration state and its active invite links. Server admins
 * only: the links are for inviting people to the whole server.
 */
export const GET = withApi(async () => {
  await requireServerAdmin();
  return Response.json({
    registrationOpen: await registrationOpen(),
    invites: await listRegistrationInvites(),
  } satisfies RegistrationInvitesResponse);
});

/** Create a link that lets someone create an account while registration is closed. */
export const POST = withApi(async (request: Request) => {
  const user = await requireServerAdmin();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const created = await createRegistrationInvite(user.id, body);
    return Response.json(created satisfies CreateRegistrationInviteResponse, { status: 201 });
  } catch (error) {
    if (error instanceof RegistrationInviteError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
