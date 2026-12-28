// How one worker runs agents (docs/runtimes.md §2): Server settings → Workers
// → a worker, and "This computer" in the desktop app.
import { ArrowLeftIcon, ContainerIcon, MonitorIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useState } from "react";

import { SaveBar, type SaveStatus, submitOnSave } from "@/components/settings/save-bar";
import { SettingsGroup, SettingsPageHeader, SettingsRow } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useAppMode } from "@/lib/app-mode";
import Link from "@/lib/link";
import { cn } from "@/lib/utils";
import { workersApi } from "@/lib/workers/client";
import { draftOf, patchOf, type SettingsDraft } from "@/lib/workers/settings-draft";
import {
  displayName,
  ENGINE_LABEL,
  formatAgo,
  runs,
  workerState,
} from "@/lib/workers/state";
import { useWorkers } from "@/lib/workers/use-workers";
import { formatBytes } from "@apex/protocol/files";
import {
  applyWorkerSettings,
  defaultWorkerSettings,
  type Availability,
  MAX_WORKER_SLOTS,
  SANDBOX_DEFAULT_CPUS,
  SANDBOX_DEFAULT_MEMORY_MIB,
  type WorkerCapabilities,
  type WorkerEngine,
  type WorkerRuntime,
  type WorkerSettings,
} from "@apex/protocol/worker-settings";
import type { WorkerInfo } from "@apex/protocol/workers";

import { StateBadge } from "./worker-state";

/** `id` null: this computer, the desktop app's one worker. */
export function WorkerSettingsScreen({ id }: { id: string | null }) {
  const { data, at, error, reload, putWorker } = useWorkers();
  const worker = data?.workers.find((known) => (id === null ? known.builtIn : known.id === id));

  return (
    <>
      {id === null ? (
        <SettingsPageHeader slug="workers" />
      ) : (
        <>
          <Link
            className="mb-4 inline-flex items-center gap-1.5 text-muted-foreground text-sm hover:text-foreground"
            href="/settings/workers"
          >
            <ArrowLeftIcon className="size-3.5" />
            Workers
          </Link>
          <div className="mb-8 space-y-1">
            <h2 className="min-w-0 truncate font-semibold text-2xl tracking-tight">
              {worker ? displayName(worker) : id === "local" ? "Built-in worker" : id}
            </h2>
            <p className="text-muted-foreground text-sm">
              {worker?.builtIn ? "Runs agents on this server's machine." : "Runs agents on another machine."}
            </p>
          </div>
        </>
      )}

      {error && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {data ? "Couldn't refresh" : "Couldn't load the settings"}: {error}
          </p>
          <Button onClick={reload} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      )}
      {!data ? (
        !error && (
          <p className="flex items-center gap-2 text-muted-foreground text-sm">
            <Spinner />
            Loading the settings…
          </p>
        )
      ) : !worker ? (
        <p className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
          There is no such worker. It may have been removed.
        </p>
      ) : worker.settings ? (
        <SettingsForm now={at} onSaved={putWorker} settings={worker.settings} worker={worker} />
      ) : (
        <p className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
          Its settings aren&apos;t known yet.
        </p>
      )}
    </>
  );
}

function SettingsForm({
  worker,
  settings,
  now,
  onSaved,
}: {
  worker: WorkerInfo;
  settings: WorkerSettings;
  /** When `worker` was read. */
  now: number;
  onSaved: (worker: WorkerInfo) => void;
}) {
  const local = useAppMode() === "local";
  // Only what was edited is kept here. The rest shows what the server says, so
  // a refresh never changes a field someone is working on.
  const [edits, setEdits] = useState<Partial<SettingsDraft>>({});
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  const stored = draftOf(settings);
  const draft = { ...stored, ...edits };
  const patch = patchOf(settings, draft);
  const dirty = Object.keys(patch).length > 0;
  const saving = status === "saving";
  const container = draft.runtime === "container";
  const defaults = defaultWorkerSettings(local ? "local" : "server");
  const capabilities = worker.capabilities ?? null;
  /** What the machine can't do now. An offline one may be set up for what it will have. */
  const missing = (found: Availability | undefined) => worker.online && found?.available === false;
  const noEngine = missing(capabilities?.docker) && missing(capabilities?.podman);

  const idle = useCallback(() => setStatus("idle"), []);
  const edit = (change: Partial<SettingsDraft>) => {
    setEdits((current) => ({ ...current, ...change }));
    setError(null);
    if (status === "saved") setStatus("idle");
  };
  /** A field left as it was isn't an edit: it follows the server again. */
  const settle = () =>
    setEdits((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([name, value]) => value !== stored[name as keyof SettingsDraft])
      )
    );

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !dirty) return;
    const checked = applyWorkerSettings(settings, patch);
    if (typeof checked === "string") return setError(checked);
    setStatus("saving");
    setError(null);
    try {
      onSaved(await workersApi.setSettings(worker.id, patch));
      setEdits({});
      setStatus("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the settings.");
      setStatus("idle");
    }
  };

  return (
    <form className="space-y-10" noValidate onBlur={settle} onKeyDown={submitOnSave} onSubmit={submit}>
      <Progress now={now} worker={worker} />

      <SettingsGroup title="Runs">
        <div className="py-4">
          <Toggle
            checked={draft.enabled}
            description={`A run is an agent working on one message. Turned off, ${local ? "this computer" : "the worker"} takes no new ones; those in progress finish.`}
            disabled={saving}
            id="worker-enabled"
            label={local ? "Run agents on this computer" : "Take runs"}
            onChange={(enabled) => edit({ enabled })}
          />
        </div>
        <NumberRow
          description={`How many agents may work at the same time, up to ${MAX_WORKER_SLOTS}. The default is ${defaults.slots}.`}
          disabled={saving}
          id="worker-slots"
          label="Runs at once"
          onChange={(slots) => edit({ slots })}
          value={draft.slots}
        />
      </SettingsGroup>

      <SettingsGroup title="Where agents run">
        <fieldset className="space-y-3 py-4" disabled={saving}>
          <legend className="sr-only">Where agents run</legend>
          <div className="grid gap-2 @2xl:grid-cols-2">
            {(["container", "local"] as const).map((runtime) => (
              <RuntimeCard
                disabled={runtime === "container" && noEngine && !container}
                key={runtime}
                local={local}
                onChoose={() => edit({ runtime })}
                runtime={runtime}
                selected={draft.runtime === runtime}
              />
            ))}
          </div>
          {!container && (settings.sandbox || settings.gpu) && (
            <p className="text-amber-700 text-xs dark:text-amber-400">
              {settings.sandbox ? "The sandbox" : "The GPU"} works only with containers, so saving turns it off too.
            </p>
          )}
          {noEngine && <InstallHint capabilities={capabilities!} container={container} local={local} />}
          {container && !noEngine && settings.runtime === "local" && (
            <p className="text-muted-foreground text-xs">
              The first time, ApexBuild&apos;s image is downloaded: more than 600 MB. Runs start when that is done.
            </p>
          )}
        </fieldset>

        {container && (
          <>
            <EngineRow
              capabilities={capabilities}
              disabled={saving}
              missing={missing}
              onChange={(engine) => edit({ engine })}
              value={draft.engine}
            />
            <div className="space-y-2 py-4">
              <CapabilityToggle
                blockedBy={draft.gpu ? "A sandbox can't use the GPU. Turn the GPU off first." : null}
                capability={capabilities?.sandbox}
                containersOn={settings.runtime === "container"}
                checked={draft.sandbox}
                description="Each run gets a small virtual machine of its own (BoxLite) instead of a container. That separates agents from the machine more strongly, but the first start takes minutes, and agents reach only the public internet, not your own network."
                disabled={saving}
                id="worker-sandbox"
                label="Sandbox"
                onChange={(sandbox) => edit({ sandbox })}
                online={worker.online}
              />
              <CapabilityToggle
                blockedBy={draft.sandbox ? "A sandbox can't use the GPU. Turn the sandbox off first." : null}
                capability={capabilities?.gpu}
                containersOn={settings.runtime === "container"}
                checked={draft.gpu}
                description="Runs can use the machine's NVIDIA GPUs, and share them."
                disabled={saving}
                id="worker-gpu"
                label="GPU"
                onChange={(gpu) => edit({ gpu })}
                online={worker.online}
              />
            </div>
          </>
        )}
      </SettingsGroup>

      {container && (
        <SettingsGroup title="Each run">
          <SettingsRow
            description="For workspaces that didn't choose an image. Leave it empty for ApexBuild's own, which has git, Node, Python and the usual tools."
            htmlFor="worker-image"
            label="Default image"
          >
            <Input
              aria-describedby="worker-image-description"
              autoComplete="off"
              className="font-mono"
              disabled={saving}
              id="worker-image"
              onChange={(event) => edit({ defaultImage: event.target.value })}
              placeholder="ApexBuild's own"
              spellCheck={false}
              value={draft.defaultImage}
            />
          </SettingsRow>
          <NumberRow
            description={
              draft.sandbox
                ? `The most a run may use. Leave it empty for ${SANDBOX_DEFAULT_CPUS}.`
                : "The most a run may use. Leave it empty for no limit."
            }
            disabled={saving}
            id="worker-cpus"
            label="CPUs"
            onChange={(cpus) => edit({ cpus })}
            placeholder={draft.sandbox ? String(SANDBOX_DEFAULT_CPUS) : "No limit"}
            value={draft.cpus}
          />
          <NumberRow
            description={
              draft.sandbox
                ? `The most a run may use, at least 0.5 GB. Leave it empty for ${SANDBOX_DEFAULT_MEMORY_MIB / 1024} GB.`
                : "The most a run may use, at least 0.5 GB. Leave it empty for no limit."
            }
            disabled={saving}
            id="worker-memory"
            label="Memory"
            onChange={(memoryGb) => edit({ memoryGb })}
            placeholder={draft.sandbox ? String(SANDBOX_DEFAULT_MEMORY_MIB / 1024) : "No limit"}
            unit="GB"
            value={draft.memoryGb}
          />
        </SettingsGroup>
      )}

      <SettingsGroup title="Session files">
        <div className="space-y-2 py-4 text-muted-foreground text-sm">
          <p>
            {container
              ? "Between messages, a session's working folder stays here, with its repositories and installed packages, so the next message starts quickly. When it is deleted, the conversation and pushed branches stay, and the next message clones the repositories again. Changes that were never pushed are lost."
              : `Without containers nothing is kept: each run starts in an empty folder and clones its repositories again.${worker.sessionData ? " What runs in containers left stays until containers are used again." : ""}`}
          </p>
          <p className="text-foreground">{sessionFilesNow(worker)}</p>
        </div>
        {container && (
          <>
            <NumberRow
              description={`Compress the files of a session without new messages for this long. The default is ${defaults.sessionData.compactAfterHours}; empty means never.`}
              disabled={saving}
              id="worker-compact"
              label="Pack after"
              onChange={(compactAfterHours) => edit({ compactAfterHours })}
              placeholder="Never"
              unit="hours"
              value={draft.compactAfterHours}
            />
            <NumberRow
              description={`Delete the files of a session without new messages for this long. The default is ${defaults.sessionData.keepDays}; empty means no limit.`}
              disabled={saving}
              id="worker-keep"
              label="Keep for"
              onChange={(keepDays) => edit({ keepDays })}
              placeholder="No limit"
              unit="days"
              value={draft.keepDays}
            />
            <NumberRow
              description={`The same for sessions of subagents, which rarely get another message. The default is ${defaults.sessionData.subagentKeepDays}; empty means no limit.`}
              disabled={saving}
              id="worker-keep-subagents"
              label="Keep subagents' for"
              onChange={(subagentKeepDays) => edit({ subagentKeepDays })}
              placeholder="No limit"
              unit="days"
              value={draft.subagentKeepDays}
            />
            <NumberRow
              description="When all files together take more, those unused the longest are packed, then deleted. Empty, the default, means no limit."
              disabled={saving}
              id="worker-max"
              label="At most"
              onChange={(maxGb) => edit({ maxGb })}
              placeholder="No limit"
              unit="GB"
              value={draft.maxGb}
            />
          </>
        )}
      </SettingsGroup>

      <SaveBar
        dirty={dirty}
        error={error}
        onDiscard={() => {
          setEdits({});
          setError(null);
        }}
        onIdle={idle}
        status={status}
      />
    </form>
  );
}

function sessionFilesNow({ sessionData, lastSeenAt }: WorkerInfo) {
  if (sessionData) {
    const { sessions, bytes } = sessionData;
    return `Now: ${sessions === 1 ? "1 session" : `${sessions} sessions`}, ${formatBytes(bytes)}.`;
  }
  return sessionData === null && lastSeenAt ? "Now: none." : "How much it keeps isn't known yet.";
}

/** What the worker is doing, and how far it is with the settings. */
function Progress({ worker, now }: { worker: WorkerInfo; now: number }) {
  const local = useAppMode() === "local";
  const it = local ? "This computer" : "The worker";
  const state = workerState(worker);
  const message = worker.status?.message;
  // Until its next heartbeat's answer it goes on with the settings before.
  const sending = !!worker.status && worker.status.revision < worker.revision;
  let text: ReactNode;
  if (state === "offline") {
    text = worker.lastSeenAt
      ? `${it} is offline. It gets the settings as soon as it is back.`
      : `${it} hasn't connected yet. You can set it up now: it gets the settings when it connects.`;
  } else if (sending) {
    text = `${it} is getting the new settings. Runs in progress aren't cut off.`;
  } else if (state === "off") {
    text = `${it} takes no new runs. Those in progress finish.`;
  } else if (state === "preparing") {
    text = (
      <>
        {message ?? "It is applying the settings."}{" "}
        <span className="text-muted-foreground">
          It takes new runs when it is done. Runs in progress aren&apos;t cut off.
        </span>
      </>
    );
  } else if (state === "problem") {
    text = (
      <>
        <span className="text-destructive">{message ?? "It can't run agents with these settings."}</span>{" "}
        <span className="text-muted-foreground">It takes no new runs until this is solved.</span>
      </>
    );
  } else {
    text = `${it} takes runs with these settings. Changes count from the next run on.`;
  }

  return (
    <div
      className={cn(
        "space-y-2 rounded-lg border p-3 text-sm",
        state === "problem" && !sending ? "border-destructive/30 bg-destructive/5" : "bg-muted/40"
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs tabular-nums">
        <StateBadge state={sending && state !== "off" ? "preparing" : state} />
        {worker.online && <span>{worker.active ? `${runs(worker.active)} in progress` : "No runs now"}</span>}
        {!worker.online && worker.lastSeenAt && (
          <span title={new Date(worker.lastSeenAt).toLocaleString()}>
            seen {formatAgo(Date.parse(worker.lastSeenAt), now)}
          </span>
        )}
      </div>
      {/* Room for two lines on a narrow screen, so the form doesn't move while a save is applied. */}
      <p aria-live="polite" className="min-h-10 break-words @2xl:min-h-0">
        {text}
      </p>
    </div>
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
              ? "Agents run as programs on this computer with limited access: some tools, such as the shell, may be missing."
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
        Without it, agents can run {local ? "directly on this computer" : "on the machine itself"}, with limited access.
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

const ENGINES = ["auto", "docker", "podman"] as const;

/** Its reason, which mostly names the engine itself. */
function whyMissing(engine: "docker" | "podman", { reason = "not found" }: Availability) {
  const label = ENGINE_LABEL[engine];
  return reason.includes(label) ? reason : `${label}: ${reason}`;
}

/** Docker or Podman, with what was found of each. */
function EngineRow({
  value,
  capabilities,
  missing,
  disabled,
  onChange,
}: {
  value: WorkerEngine;
  capabilities: WorkerCapabilities | null;
  missing: (found: Availability | undefined) => boolean;
  disabled: boolean;
  onChange: (engine: WorkerEngine) => void;
}) {
  const items = ENGINES.map((engine) => ({
    value: engine,
    label: engine === "auto" ? "Automatic" : ENGINE_LABEL[engine],
  }));
  return (
    <SettingsRow
      description="What starts the containers. Automatic takes Docker, or Podman when there is no Docker."
      htmlFor="worker-engine"
      label="Docker or Podman"
    >
      <div className="space-y-2">
        <Select
          items={items}
          onValueChange={(next) => {
            const engine = ENGINES.find((known) => known === next);
            if (engine) onChange(engine);
          }}
          value={value}
        >
          <SelectTrigger
            aria-describedby="worker-engine-description worker-engine-found"
            className="w-full @2xl:w-56"
            disabled={disabled}
            id="worker-engine"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map((item) => (
              <SelectItem
                disabled={item.value !== "auto" && item.value !== value && missing(capabilities?.[item.value])}
                key={item.value}
                value={item.value}
              >
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="space-y-0.5 text-muted-foreground text-xs tabular-nums" id="worker-engine-found">
          {capabilities ? (
            (["docker", "podman"] as const).map((engine) => {
              const { available, detail } = capabilities[engine];
              const chosen = value === engine && !available;
              return (
                <p className={cn("break-words", chosen && "text-destructive")} key={engine}>
                  {available ? `${ENGINE_LABEL[engine]} ${detail ?? "found"}` : whyMissing(engine, capabilities[engine])}
                </p>
              );
            })
          ) : (
            <p>What the machine has isn&apos;t known yet.</p>
          )}
        </div>
      </div>
    </SettingsRow>
  );
}

function NumberRow({
  id,
  label,
  description,
  value,
  onChange,
  placeholder,
  unit,
  disabled,
}: {
  id: string;
  label: string;
  description: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  unit?: string;
  disabled: boolean;
}) {
  return (
    <SettingsRow description={description} htmlFor={id} label={label}>
      <div className="flex items-center gap-2">
        {/* Not type="number": that gives an empty value, "no limit", for a typo. */}
        <Input
          aria-describedby={`${id}-description${unit ? ` ${id}-unit` : ""}`}
          autoComplete="off"
          className="w-28 tabular-nums"
          disabled={disabled}
          id={id}
          inputMode="decimal"
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          value={value}
        />
        {unit && (
          <span className="text-muted-foreground text-sm" id={`${id}-unit`}>
            {unit}
          </span>
        )}
      </div>
    </SettingsRow>
  );
}

function Toggle({
  id,
  label,
  description,
  note,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  /** What was found, or why it can't be turned on. */
  note?: ReactNode;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={cn(
        "flex gap-3 rounded-lg border p-3",
        disabled ? "cursor-not-allowed" : "cursor-pointer hover:bg-muted/50"
      )}
    >
      <input
        aria-describedby={`${id}-description`}
        aria-labelledby={`${id}-label`}
        checked={checked}
        className="mt-0.5 size-4 shrink-0 accent-primary disabled:opacity-50"
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
        type="checkbox"
      />
      <span className="min-w-0">
        <span className="block font-medium text-sm" id={`${id}-label`}>
          {label}
        </span>
        <span className="block text-muted-foreground text-xs" id={`${id}-description`}>
          {description}
          {note && <span className="mt-1 block break-words">{note}</span>}
        </span>
      </span>
    </label>
  );
}

/** A switch for something not every machine can do. What is on can always be turned off. */
function CapabilityToggle({
  capability,
  containersOn,
  online,
  blockedBy,
  checked,
  disabled,
  ...toggle
}: {
  id: string;
  label: string;
  description: string;
  /** Undefined until the worker has looked. */
  capability: Availability | undefined;
  /** The saved settings have them. Some things only a container can find out. */
  containersOn: boolean;
  online: boolean;
  /** Why the other switch keeps this one off. */
  blockedBy: string | null;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  const reason = capability?.available === false ? (capability.reason ?? "This machine can't do it.") : null;
  const missing = reason !== null && online;
  let note: ReactNode;
  if (capability?.unknown) {
    // Nothing is wrong, and there is a way to find out.
    note = containersOn
      ? "Whether this machine can do it is checked as soon as containers run."
      : "Whether this machine can do it is checked once containers run. Save with containers first.";
  } else if (reason !== null) {
    note = (
      <span className={checked ? "text-destructive" : "text-amber-700 dark:text-amber-400"}>
        {online ? reason : `When it was last online: ${reason}`}
      </span>
    );
  } else if (blockedBy) {
    note = <span className="text-amber-700 dark:text-amber-400">{blockedBy}</span>;
  } else if (capability) {
    note = capability.detail && `Found: ${capability.detail}`;
  } else {
    note = "Whether this machine can do it isn't known yet.";
  }
  return (
    <Toggle
      {...toggle}
      checked={checked}
      disabled={disabled || (!checked && (missing || blockedBy !== null))}
      note={note}
    />
  );
}
