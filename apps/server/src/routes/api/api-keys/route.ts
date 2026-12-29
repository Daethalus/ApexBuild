import { ApiKeyError, createApiKey, listApiKeys } from "../../../server/api-keys-store.ts";
import { requireBrowserUser, requireThisComputer, withApi } from "../../../server/auth-guard.ts";
import type { ApiKeysResponse, CreateApiKeyRequest } from "../../../lib/api-keys/types.ts";

/**
 * The signed-in user's API keys, newest first. They authenticate the API
 * outside the browser with `Authorization: Bearer <key>`.
 *
 * Only the browser session may manage keys: an API key can't list or create
 * others, so revoking a leaked one is always enough.
 */
export const GET = withApi(async () => {
  const user = await requireBrowserUser();
  return Response.json({ keys: await listApiKeys(user.id) } satisfies ApiKeysResponse);
});

/**
 * Create a key. Body: `CreateApiKeyRequest`; returns it with `token`, once. Not
 * on a paired device: the key would still work when the device is removed.
 */
export const POST = withApi(async (request: Request) => {
  const user = await requireThisComputer();
  let body: CreateApiKeyRequest = {};
  const raw = await request.text();
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    return Response.json(await createApiKey(user.id, body), { status: 201 });
  } catch (error) {
    if (error instanceof ApiKeyError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
