// Where a worker runs agents: containers, or programs on its machine
// (docs/runtimes.md §1). On its settings page and in the welcome setup.
import { ContainerIcon, MonitorIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useAppMode } from "@/lib/app-mode";
import { cn } from "@/lib/utils";
import { ENGINE_LABEL } from "@/lib/workers/state";
import type { Availability, WorkerCapabilities, WorkerRuntime } from "@apex/protocol/worker-settings";
import type { WorkerInfo } from "@apex/protocol/workers";

export function RuntimeChoice({
  worker,
  value,
  saved,
  disabled,
  onChange,
  children,
}: {
  worker: WorkerInfo;
  value: WorkerRuntime;
  /** What the worker's settings say; `value` may not be saved yet. */
  saved: WorkerRuntime;
  disabled: boolean;
  onChange: (runtime: WorkerRuntime) => void;
  /** More to say about the choice, below it. */
  children?: ReactNode;
}) {
  const local = useAppMode() === "local";
  const container = value === "container";
  const { capabilities } = worker;
  // An offline worker may be set up for what its machine will have.
  const noEngine = worker.online && !!capabilities && !capabilities.docker.available && !capabilities.podman.available;
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="sr-only">Where agents run</legend>
      <div className="grid gap-2 @2xl:grid-cols-2">
        {(["container", "local"] as const).map((runtime) => (
          <RuntimeCard
            disabled={runtime === "container" && noEngine && !container}
            key={runtime}
            local={local}
            onChoose={() => onChange(runtime)}
            runtime={runtime}
            selected={value === runtime}
          />
        ))}
      </div>
      {children}
      {noEngine && <InstallHint capabilities={capabilities} container={container} local={local} />}
      {container && !noEngine && saved === "local" && (
        <p className="text-muted-foreground text-xs">
          The first time, ApexBuild&apos;s image is downloaded: more than 600 MB. Runs start when that is done.
        </p>
      )}
    </fieldset>
  );
}

/** Full access inside containers, or a guarded process: one sentence each. */
function RuntimeCard({
  runtime,
  local,
  selected,
  disabled,
  onChoose,
}: {
  runtime: WorkerRuntime;
  local: boolean;
  selected: boolean;
  disabled: boolean;
  onChoose: () => void;
}) {
  const container = runtime === "container";
  const Icon = container ? ContainerIcon : MonitorIcon;
  return (
    <label
      className={cn(
        "flex gap-3 rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50",
        selected ? "border-primary bg-primary/5" : !disabled && "hover:bg-muted/50",
        disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
      )}
    >
      <input
        checked={selected}
        className="sr-only"
        disabled={disabled}
        name="worker-runtime"
        onChange={onChoose}
        type="radio"
        value={runtime}
      />
      <Icon className={cn("mt-0.5 size-4 shrink-0", selected ? "text-primary" : "text-muted-foreground")} />
      <span>
        <span className="block font-medium text-sm">
          {container ? "Containers" : local ? "Directly on this computer" : "This machine"}
          {container && <span className="font-normal text-muted-foreground"> · recommended</span>}
        </span>
        <span className="block text-muted-foreground text-xs">
          {container
            ? "Each run gets a container of its own, in which the agent can use every tool and install what it needs."
            : local
              ? "Agents run as programs on this computer. Unless you give them full access, some tools, such as the shell, may be missing."
              : "Agents run as programs on the worker's machine with limited access: some tools, such as the shell, may be missing. For development."}
        </span>
      </span>
    </label>
  );
}

/** What a person has to install before the machine can run containers, and what works without. */
function InstallHint({
  capabilities,
  container,
  local,
}: {
  capabilities: WorkerCapabilities;
  /** They are chosen, so what was found of each engine is shown below. */
  container: boolean;
  local: boolean;
}) {
  const { platform } = capabilities;
  return (
    <div className="space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
      <p className="font-medium">Containers need Docker or Podman</p>
      <p>
        {platform === "win32"
          ? "Install Docker Desktop, or start it if you have it. It needs WSL, the Linux inside Windows: when it asks to install or update WSL, agree."
          : platform === "darwin"
            ? "Install Docker Desktop or Podman Desktop, or start it if you have it."
            : `Install Docker or Podman${local ? "" : " on the worker's machine"}, or start it if it is installed. ${local ? "Your user has to be allowed to use it." : "A worker that itself runs in a container also needs Docker's socket: start it with -v /var/run/docker.sock:/var/run/docker.sock."}`}{" "}
        This page notices it by itself within a minute.
      </p>
      <p>
        Without it, agents can run {local ? "directly on this computer" : "on the machine itself"}, with limited access{local && " unless you give them more"}.
      </p>
      {!container &&
        (["docker", "podman"] as const).map((engine) => (
          <p className="break-words text-muted-foreground text-xs" key={engine}>
            {whyMissing(engine, capabilities[engine])}
          </p>
        ))}
    </div>
  );
}

/** Its reason, which mostly names the engine itself. */
export function whyMissing(engine: "docker" | "podman", { reason = "not found" }: Availability) {
  const label = ENGINE_LABEL[engine];
  return reason.includes(label) ? reason : `${label}: ${reason}`;
}
