import type { GitAuthor } from "@apex/protocol/git";

import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { getGitAuthor, GitStoreError, setGitAuthor } from "../../../../server/git-store.ts";

/**
 * The identity of the commits the signed-in user's runs make, in every
 * workspace (Settings → Git access, docs/user-git-access.md). Empty fields
 * fall back to each agent's own name and the placeholder email.
 */
export const GET = withApi(async () => {
  const user = await requireUser();
  return Response.json((await getGitAuthor(user.id)) satisfies GitAuthor);
});

/** Set `name` and/or `email`; fields left out keep their values. */
export const PUT = withApi(async (request: Request) => {
  const user = await requireUser();
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    return Response.json((await setGitAuthor(user.id, input)) satisfies GitAuthor);
  } catch (error) {
    if (error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
