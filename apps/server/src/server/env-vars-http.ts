// The REST side of workspace environment variables.
import { EnvVarError } from "./env-vars-store.ts";
import { SecretError } from "./secrets.ts";

/** `EnvVarError` and `SecretError` as JSON with their status; anything else is rethrown. */
export function envVarErrorResponse(error: unknown): Response {
  if (error instanceof EnvVarError || error instanceof SecretError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}

/** A request's JSON object body, or a 400 answer. */
export async function envVarBody<T>(request: Request): Promise<T | Response> {
  const text = await request.text();
  if (!text.trim()) return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return Response.json({ error: "The body must be a JSON object." }, { status: 400 });
    }
    return parsed as T;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
}
