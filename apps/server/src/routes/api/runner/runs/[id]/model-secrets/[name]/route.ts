import { eq } from "drizzle-orm";

import { isRotatableModelSecret } from "@apex/protocol/model-secrets";

import { db } from "../../../../../../../server/db/index.ts";
import { sessions } from "../../../../../../../server/db/schema.ts";
import { ModelSecretsError, saveRefreshedModelSecret } from "../../../../../../../server/model-secrets-store.ts";
import { authorize } from "../../../../../../../server/runs.ts";
import { readRunToken } from "../../../../../../../server/runner-protocol.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Runner API: a runtime refreshed a model secret and the worker sends the
 * new value back (Codex's ChatGPT sign-in rewrites auth.json's tokens, and
 * refreshing rotates the refresh token): `{ value, id }`, the id of the
 * secret it refreshed. Only secrets that rotate are
 * accepted, and they go back where the run got them: the model secrets of
 * the user whose session it is. Requires the run
 * token.
 *
 * 404: unknown run or wrong token, or the secret was removed. 400: unknown secret, invalid body, or a
 * session with no user (its run had no model secrets to rotate).
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/runner/runs/[id]/model-secrets/[name]">
) {
  const { id, name } = await ctx.params;
  const run = await authorize(null, id, readRunToken(request));
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  if (!isRotatableModelSecret(name)) {
    return Response.json({ error: "That model secret can't be written by a run." }, { status: 400 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const [session] = await db()
    .select({ userId: sessions.userId })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  if (!session) return Response.json({ error: "Run not found" }, { status: 404 });
  if (!session.userId) {
    return Response.json(
      { error: "This run belongs to no user, so it has no model secrets to write back." },
      { status: 400 }
    );
  }
  try {
    if (!(await saveRefreshedModelSecret(session.userId, name, body, run.modelSecretId))) {
      return Response.json({ error: "Model secret not found" }, { status: 404 });
    }
  } catch (err) {
    if (err instanceof ModelSecretsError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
  return new Response(null, { status: 204 });
}
