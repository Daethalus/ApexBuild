import type {
  DirectorResponse,
  UpdateDirectorRequest,
} from "@apex/protocol/director";

import { requireUser, withApi } from "../../../server/auth-guard.ts";
import { DirectorError, getOrCreateDirector, updateDirector } from "../../../server/director-store.ts";

/** The signed-in user's director, created on first read. */
export const GET = withApi(async () => {
  const user = await requireUser();
  return Response.json(
    { director: await getOrCreateDirector(user.id) } satisfies DirectorResponse
  );
});

/** Edit the name, instructions or runtime chain. Body: `UpdateDirectorRequest`. */
export const PATCH = withApi(async (request: Request) => {
  const user = await requireUser();
  let body: UpdateDirectorRequest;
  try {
    body = (await request.json()) as UpdateDirectorRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    return Response.json(
      { director: await updateDirector(user.id, body) } satisfies DirectorResponse
    );
  } catch (err) {
    if (err instanceof DirectorError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
});
