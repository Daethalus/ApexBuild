// Where the worker loop of `@apex/worker` starts, in this process. `start.ts`
// calls it once the server listens and stops it before the runs are settled.
//
// Not wired yet: the package doesn't exist on this branch. To wire it, start
// the package's worker in `startWorker` with these options and return its
// stop function. Without a worker, runs stay queued and their session says so.

export type WorkerOptions = {
  /** Where the worker and its runners reach the server: always loopback. */
  url: string;
  /** The bearer token for `/api/worker/*`, new at each start. */
  token: string;
  /** Runs at once; at least 1. */
  slots: number;
  /** Where the sandboxes' folders go. */
  sandboxDirectory: string;
};

export type RunningWorker = {
  /** End every run's process, then resolve. */
  stop: () => Promise<void>;
};

/** Null while there is no worker to start. */
export async function startWorker(_options: WorkerOptions): Promise<RunningWorker | null> {
  return null;
}
