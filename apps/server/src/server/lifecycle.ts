// How the process stops: event streams and long polls end first, then what the
// caller registered (the worker, the database), then it exits.
//
// While it drains, `/api/health` answers 503 and new claims and event streams
// are refused with 503, which every client retries.
type Closer = { name: string; close: () => void };

const closers = new Set<Closer>();
let draining = false;

/** True from the moment the process starts to stop. */
export const isDraining = (): boolean => draining;

/** The answer a stream or long-poll route gives while the process drains. */
export function drainingResponse(): Response {
  return Response.json(
    { error: "The server is shutting down." },
    { status: 503, headers: { "Retry-After": "1", "Cache-Control": "no-store" } }
  );
}

/**
 * Call `close` when the process starts draining; returns a function that
 * unregisters it (call it when the resource closes on its own). Closers run in
 * registration order. While draining, `close` runs right away.
 */
export function onDrain(name: string, close: () => void): () => void {
  if (draining) {
    run(name, close);
    return () => {};
  }
  const closer = { name, close };
  closers.add(closer);
  return () => {
    closers.delete(closer);
  };
}

/** Set the flag and run every closer once. Idempotent. */
export function beginDrain(): void {
  if (draining) return;
  draining = true;
  for (const closer of [...closers]) {
    closers.delete(closer);
    run(closer.name, closer.close);
  }
}

/** Serve again after a drain: a server started again in the same process (tests). */
export function endDrain(): void {
  draining = false;
}

function run(name: string, close: () => void) {
  try {
    close();
  } catch (err) {
    console.error(`[shutdown] Closing ${name} failed:`, err);
  }
}
