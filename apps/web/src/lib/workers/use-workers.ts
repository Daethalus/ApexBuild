import { useCallback, useEffect, useState } from "react";

import { useAppMode } from "@/lib/app-mode";
import { usePoll } from "@/lib/use-poll";
import type { WorkerRuntime } from "@apex/protocol/worker-settings";
import type { WorkerInfo } from "@apex/protocol/workers";

import { workersApi } from "./client";

const pause = () => 3_000;

/** The server's workers, kept up to date while the page is shown. For server admins. */
export function useWorkers() {
  const { put, ...poll } = usePoll(workersApi.list, pause);
  /** Show a worker as a save answered it. */
  const putWorker = useCallback(
    (worker: WorkerInfo) =>
      put(
        (data) =>
          data && {
            ...data,
            workers: data.workers.map((known) => (known.id === worker.id ? worker : known)),
          }
      ),
    [put]
  );
  return { ...poll, putWorker };
}

/** In the desktop app, how agents run on this computer. Null online, and until it is known. */
export function useLocalRuntime(): WorkerRuntime | null {
  const local = useAppMode() === "local";
  const [runtime, setRuntime] = useState<WorkerRuntime | null>(null);
  useEffect(() => {
    if (!local) return;
    let cancelled = false;
    workersApi.list().then(
      ({ workers }) => {
        if (!cancelled) setRuntime(workers.find(({ builtIn }) => builtIn)?.settings?.runtime ?? null);
      },
      () => {} // It only chooses between texts.
    );
    return () => {
      cancelled = true;
    };
  }, [local]);
  return runtime;
}
