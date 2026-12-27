import type { ModelSecretList } from "@apex/protocol/model-secrets";

import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { listUserModelSecrets, ModelSecretsError } from "../../../../server/model-secrets-store.ts";
import { usingDevelopmentKey } from "../../../../server/secrets.ts";

/**
 * The signed-in user's model secrets (Settings → Model secrets,
 * docs/user-ownership.md), without their values. A user only ever reads their
 * own. Values are encrypted with the user and variable as context.
 */
export const GET = withApi(async () => {
  const user = await requireUser();
  try {
    return Response.json({
      secrets: await listUserModelSecrets(user.id),
      developmentKey: usingDevelopmentKey(),
    } satisfies ModelSecretList);
  } catch (error) {
    if (error instanceof ModelSecretsError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
