import type { ModelSecretList } from "@apex/protocol/model-secrets";

import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { db } from "../../../../server/db/index.ts";
import { checkModels, checkUnreadModels } from "../../../../server/discoveries.ts";
import {
  addUserModelSecret,
  listUserModelSecrets,
  loadModelSecretStrategy,
  ModelSecretsError,
  setModelSecretStrategy,
} from "../../../../server/model-secrets-store.ts";

/**
 * The signed-in user's model secrets (Settings → Model secrets,
 * model secrets), without their values. A user only ever reads their
 * own. Values are encrypted with the user and variable as context. The page shows
 * what an endpoint has, so a look at it gets what wasn't read yet.
 */
export const GET = withApi(async () => {
  const user = await requireUser();
  const secrets = await listUserModelSecrets(user.id);
  if (secrets.some(({ endpoint }) => endpoint && (endpoint.models === null || endpoint.error))) await checkUnreadModels(user.id);
  return Response.json({
    secrets,
    strategy: await loadModelSecretStrategy(db(), user.id),
    developmentKey: false,
  } satisfies ModelSecretList);
});

/**
 * Add a model secret: `{ name, value, label?, endpoint? }`, always next to the
 * ones the user has, for the same variable too. `endpoint` is `{ baseUrl, api }`,
 * for an OpenAI-compatible API and only for one. The response never contains the value.
 * Runs of theirs that start afterwards can use it (chats, task sessions,
 * subagents, the workflows they execute, their director), and a model check is
 * queued to update the model pickers.
 */
export const POST = withApi(async (request: Request) => {
  const user = await requireUser();
  const input = await request.json().catch(() => null);
  try {
    const secret = await addUserModelSecret(user.id, input);
    await checkModels(user.id);
    return Response.json({ secret }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});

/** How runs choose between a provider's secrets: `{ strategy }`. */
export const PATCH = withApi(async (request: Request) => {
  const user = await requireUser();
  const input = await request.json().catch(() => null);
  try {
    return Response.json({ strategy: await setModelSecretStrategy(user.id, input) });
  } catch (error) {
    return errorResponse(error);
  }
});

function errorResponse(error: unknown) {
  if (error instanceof ModelSecretsError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}
