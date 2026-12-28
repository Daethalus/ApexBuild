// The welcome setup's "Where agents run" step in the desktop app. A choice is
// saved as it is made; everything else about it is in Settings → This computer.
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { workersApi } from "@/lib/workers/client";
import { draftOf, patchOf } from "@/lib/workers/settings-draft";
import { useWorkers } from "@/lib/workers/use-workers";
import type { WorkerRuntime } from "@apex/protocol/worker-settings";

import { RuntimeChoice } from "./runtime-choice";
import { WorkerProgress } from "./worker-state";

export function RuntimeSetup({ onRuntimeChange }: { onRuntimeChange: (runtime: WorkerRuntime) => void }) {
  const { data, at, error, reload, putWorker } = useWorkers();
  /** The choice being saved. */
  const [saving, setSaving] = useState<WorkerRuntime | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const worker = data?.workers.find(({ builtIn }) => builtIn);
  const settings = worker?.settings;
  const runtime = settings?.runtime;

  useEffect(() => {
    if (runtime) onRuntimeChange(runtime);
  }, [runtime, onRuntimeChange]);

  if (!worker || !settings) {
    return error ? (
      <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
        <p className="min-w-0 flex-1 text-destructive" role="alert">
          Couldn&apos;t load the settings: {error}
        </p>
        <Button onClick={reload} size="sm" variant="outline">
          Try again
        </Button>
      </div>
    ) : (
      <p className="flex items-center gap-2 text-muted-foreground text-sm">
        <Spinner />
        Looking at this computer…
      </p>
    );
  }

  const choose = async (next: WorkerRuntime) => {
    setSaving(next);
    setSaveError(null);
    try {
      putWorker(await workersApi.setSettings(worker.id, patchOf(settings, { ...draftOf(settings), runtime: next })));
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Couldn't save the choice.");
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="@container space-y-3">
      <RuntimeChoice
        disabled={saving !== null}
        onChange={(next) => void choose(next)}
        saved={settings.runtime}
        value={saving ?? settings.runtime}
        worker={worker}
      />
      {saveError && (
        <p className="text-destructive text-sm" role="alert">
          {saveError}
        </p>
      )}
      <WorkerProgress now={at} worker={worker} />
    </div>
  );
}
