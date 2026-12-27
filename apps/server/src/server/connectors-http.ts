// The REST side of workspace connectors.
import { ConnectorError } from "./connectors-client.ts";
import { SecretError } from "./secrets.ts";

/** `ConnectorError` and `SecretError` as JSON with their status; anything else is rethrown. */
export function connectorErrorResponse(error: unknown): Response {
  if (error instanceof ConnectorError || error instanceof SecretError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}

/** A request's JSON object body, or a 400 answer. */
export async function connectorBody<T>(request: Request): Promise<T | Response> {
  const text = await request.text();
  if (!text.trim()) return {} as T;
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
