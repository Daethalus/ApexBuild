// The JSON error the worker API's routes return for expected failures
// (`WorkerError`). A route rethrows anything else as a 500.
import { WorkerError } from "./dispatch.ts";

/** The `{ error }` response for a known worker-API failure, or null to rethrow. */
export function workerErrorResponse(error: unknown): Response | null {
  if (!(error instanceof WorkerError)) return null;
  return Response.json({ error: error.message }, { status: error.status });
}
