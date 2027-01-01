// How one worker runs agents (docs/runtimes.md §2): Server settings → Workers
// → a worker, and "This computer" in the desktop app.
import { ArrowLeftIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useState } from "react";

import { useCurrentUser } from "@/components/auth/current-user-provider";
import { RemoteAccessSettings } from "@/components/devices/remote-access-settings";
import { SaveBar, type SaveStatus, submitOnSave } from "@/components/settings/save-bar";
import { SettingsGroup, SettingsPageHeader, SettingsRow } from "@/components/settings/settings-page";
import { Toggle } from "@/components/settings/toggle";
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
import { displayName, ENGINE_LABEL } from "@/lib/workers/state";
import { useWorkers } from "@/lib/workers/use-workers";
import { formatBytes } from "@apex/protocol/files";
import {
  applyWorkerSettings,
  defaultWorkerSettings,
  type Availability,
  MAX_WORKER_PRIORITY,
  MAX_WORKER_SLOTS,
  MIN_WORKER_PRIORITY,
  SANDBOX_DEFAULT_CPUS,
  SANDBOX_DEFAULT_MEMORY_MIB,
  type WorkerCapabilities,
  type WorkerEngine,
  type WorkerSettings,
} from "@apex/protocol/worker-settings";
import type { WorkerInfo } from "@apex/protocol/workers";

import { RuntimeChoice, whyMissing } from "./runtime-choice";
import { WorkerProgress } from "./worker-state";

/** `id` null: this computer, the desktop app's one worker. */
export function WorkerSettingsScreen({ id }: { id: string | null }) {
  const { data, at, error, reload, putWorker } = useWorkers();
  const { viaDevice } = useCurrentUser().user;
  const worker = data?.workers.find((known) => (id === null ? known.builtIn : known.id === id));

  return (
    <>
      {id === null ? (
        <>
          <SettingsPageHeader slug="workers" />
          {viaDevice && (
            <p className="mb-8 rounded-lg border bg-muted/40 p-3 text-muted-foreground text-sm">
              These are the settings of the computer ApexBuild runs on, not of the device you are using. Which
              devices may connect, and full access to the computer, can only be set there.
            </p>
          )}
        </>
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
      {id === null && !viaDevice && (
        <div className="mt-10">
          <RemoteAccessSettings />
        </div>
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
  const { viaDevice } = useCurrentUser().user;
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
      <WorkerProgress now={now} worker={worker} />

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
        {!local && (
          <NumberRow
            description={`Of the workers waiting for work, the one with the highest number goes first. The others get what it has no room for, and everything while it is off. From ${MIN_WORKER_PRIORITY} to ${MAX_WORKER_PRIORITY}; equal numbers share the work.`}
            disabled={saving}
            id="worker-priority"
            label="Priority"
            onChange={(priority) => edit({ priority })}
            signed
            value={draft.priority}
          />
        )}
      </SettingsGroup>

      <SettingsGroup title="Where agents run">
        <div className="py-4">
          <RuntimeChoice
            disabled={saving}
            onChange={(runtime) => edit({ runtime })}
            saved={settings.runtime}
            value={draft.runtime}
            worker={worker}
          >
            {!container && (settings.sandbox || settings.gpu) && (
              <p className="text-amber-700 text-xs dark:text-amber-400">
                {settings.sandbox ? "The sandbox" : "The GPU"} works only with containers, so saving turns it off too.
              </p>
            )}
            {container && settings.fullAccess && (
              <p className="text-amber-700 text-xs dark:text-amber-400">
                Full access is only for agents that run directly on this computer, so saving turns it off too.
              </p>
            )}
          </RuntimeChoice>
        </div>

        {!container && local && (
          <div className="py-4">
            <Toggle
              checked={draft.fullAccess}
              description={
                draft.fullAccess
                  ? "Every agent can read, change and delete anything you can, use your network, and read ApexBuild's own database and keys. Nothing asks you first and nothing can be undone automatically. It counts for every run, also those started by the director, workflows, API keys and MCP clients. Turn it off to keep agents in their own working folders again, from their next run."
                  : "Agents work only in their own working folders. Some tools, such as the shell, may be missing, and some runtimes may refuse to run. Turn it on to let every agent read, change and delete anything you can, use your network, and read ApexBuild's own database and keys. Do that only if you trust your agents and what they work on."
              }
              disabled={saving || (viaDevice === true && !draft.fullAccess && !settings.fullAccess)}
              id="worker-full-access"
              label="Full access to this computer"
              note={viaDevice && !settings.fullAccess && "It can only be turned on at the computer itself."}
              onChange={(fullAccess) => edit({ fullAccess })}
            />
          </div>
        )}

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
              ? "A session's working folder is deleted when it is done with a message. The conversation, what the agent remembers, sent files and pushed branches stay, and the next message clones the repositories again. A folder stays only when changes in a repository couldn't be pushed, or when a run was cut off. How long, you choose here; after that those changes are lost."
              : `Without containers nothing is kept: each run starts in an empty folder and clones its repositories again.${worker.sessionData ? " What runs in containers left stays until containers are used again." : ""}`}
          </p>
          <p className="text-foreground">{sessionFilesNow(worker)}</p>
        </div>
        {container && (
          <>
            <div className="py-4">
              <Toggle
                checked={draft.repositoryCopies}
                description="Keeps one complete copy of each repository that sessions use. New sessions and subagents then take their clones from it and download only what changed since, so they start sooner. The copies take disk space of their own, which “At most” below doesn't count."
                disabled={saving}
                id="worker-repository-copies"
                label="Keep copies of repositories"
                onChange={(repositoryCopies) => edit({ repositoryCopies })}
              />
            </div>
            <NumberRow
              description={`Compress a folder that stayed after this long without new messages. The default is ${defaults.sessionData.compactAfterHours}; empty means never.`}
              disabled={saving}
              id="worker-compact"
              label="Pack after"
              onChange={(compactAfterHours) => edit({ compactAfterHours })}
              placeholder="Never"
              unit="hours"
              value={draft.compactAfterHours}
            />
            <NumberRow
              description={`Delete a folder that stayed after this long without new messages. The default is ${defaults.sessionData.keepDays}; empty means no limit.`}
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
              description="When all folders together take more, those unused the longest are packed, then deleted. Empty, the default, means no limit."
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
    const { sessions, bytes, copies } = sessionData;
    const files = `${sessions === 1 ? "1 session" : `${sessions} sessions`}, ${formatBytes(bytes)}`;
    const repositories = copies && `copies of ${copies.count === 1 ? "1 repository" : `${copies.count} repositories`}, ${formatBytes(copies.bytes)}`;
    return `Now: ${files}${repositories ? `; ${repositories}` : ""}.`;
  }
  return sessionData === null && lastSeenAt ? "Now: none." : "How much it keeps isn't known yet.";
}

const ENGINES = ["auto", "docker", "podman"] as const;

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
  signed = false,
  disabled,
}: {
  id: string;
  label: string;
  description: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  unit?: string;
  /** It can be below zero: a phone's keypad for numbers has no minus sign. */
  signed?: boolean;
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
          inputMode={signed ? "text" : "decimal"}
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
