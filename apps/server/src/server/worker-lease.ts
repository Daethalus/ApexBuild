// A worker's lease: how long after its last request the backend still counts
// it online. Kept apart from `dispatch.ts` so the metrics store can read it
// without importing the dispatcher (which records metrics itself).

/** Milliseconds after its last request that a worker is still online. */
export const WORKER_LEASE_MS = (() => {
  const value = Number(process.env.APEX_WORKER_LEASE_MS);
  return Number.isFinite(value) && value > 0 ? value : 30_000;
})();
