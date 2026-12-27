// What the routes of the worker API share: who calls, and the JSON body.
import { authenticateWorker, WorkerError, type WorkerCredential } from "./worker-token.ts";

/**
 * Answer a worker's request: check its token, parse the body, and turn a
 * `WorkerError` into its JSON answer. Anything else becomes a 500.
 */
export async function workerRoute<Body>(
  request: Request,
  parse: (raw: unknown) => Body | null,
  shape: string,
  handle: (credential: WorkerCredential, body: Body) => Promise<Response>
): Promise<Response> {
  try {
    const credential = await authenticateWorker(request);
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const body = parse(raw);
    if (!body) return Response.json({ error: `Body must be ${shape}.` }, { status: 400 });
    return await handle(credential, body);
  } catch (err) {
    if (err instanceof WorkerError) return Response.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
