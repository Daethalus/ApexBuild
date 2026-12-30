// Workspace → General: which workers take the workspace's work
// (docs/architecture.md §5.7). Any that is there for it, or only chosen ones.
import { useEffect, useState } from "react";

import { SettingsRow } from "@/components/settings/settings-page";
import { Toggle } from "@/components/settings/toggle";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import { displayName } from "@/lib/workers/state";
import { workspaceApi } from "@/lib/workspaces/links";
import type { WorkspaceWorker, WorkspaceWorkersResponse } from "@apex/protocol/workers";

const CHOICES = [
  { value: "any", label: "Any worker" },
  { value: "chosen", label: "Only the ones I choose" },
];

const stateOf = ({ online, enabled }: WorkspaceWorker) =>
  enabled ? (online ? "Online" : "Offline") : "Turned off by a server admin";

export function WorkspaceWorkers({
  workspace,
  value,
  disabled,
  onChange,
}: {
  /** Its slug. */
  workspace: string;
  /** The chosen ones' names; null for any. */
  value: string[] | null;
  disabled: boolean;
  onChange: (workers: string[] | null) => void;
}) {
  const [workers, setWorkers] = useState<WorkspaceWorker[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    request<WorkspaceWorkersResponse>(workspaceApi(workspace, "/workers")).then(
      (found) => {
        if (!cancelled) setWorkers(found.workers);
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Couldn't load the workers.");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  const choose = (id: string, chosen: boolean) =>
    onChange([...(value ?? []).filter((name) => name !== id), ...(chosen ? [id] : [])].sort());

  // Chosen once, and since removed or given to another organization. It stays
  // until someone takes it out: without it, others would take the work.
  const gone = workers && value ? value.filter((id) => !workers.some((worker) => worker.id === id)) : [];

  return (
    <SettingsRow
      description="The machines that run this workspace's agents. If none of the chosen ones is available, work waits for them. A director works for all your workspaces, so this doesn't count for it."
      htmlFor="workspace-workers"
      label="Runs on"
    >
      <Select
        items={CHOICES}
        onValueChange={(next) => onChange(next === "chosen" ? (value ?? []) : null)}
        value={value ? "chosen" : "any"}
      >
        <SelectTrigger aria-describedby="workspace-workers-description" className="w-full" disabled={disabled} id="workspace-workers">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {CHOICES.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value && (
        <div className="mt-3 space-y-2">
          {workers?.map((worker) => (
            <Toggle
              checked={value.includes(worker.id)}
              description={stateOf(worker)}
              disabled={disabled}
              id={`workspace-worker-${worker.id}`}
              key={worker.id}
              label={displayName(worker)}
              onChange={(chosen) => choose(worker.id, chosen)}
            />
          ))}
          {gone.map((id) => (
            <Toggle
              checked
              description="No longer there for this workspace"
              disabled={disabled}
              id={`workspace-worker-${id}`}
              key={id}
              label={id}
              onChange={() => choose(id, false)}
            />
          ))}
          {!workers &&
            (error ? (
              <p className="text-destructive text-sm" role="alert">{error}</p>
            ) : (
              <p className="flex items-center gap-2 text-muted-foreground text-sm">
                <Spinner />
                Loading the workers…
              </p>
            ))}
        </div>
      )}
    </SettingsRow>
  );
}
