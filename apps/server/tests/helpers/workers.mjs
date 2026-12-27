// External workers for tests that speak the worker API themselves.
const tokens = new Map();

/** The token of the external worker `id`, which is added on first use. */
export function workerTokenFor(id) {
  if (!tokens.has(id)) {
    tokens.set(
      id,
      import("../../src/server/workers-store.ts").then(async ({ createWorker }) => (await createWorker(id)).token)
    );
  }
  return tokens.get(id);
}
