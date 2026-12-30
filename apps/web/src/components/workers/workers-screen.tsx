import { CheckIcon, ChevronRightIcon, CopyIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import Link from "@/lib/link";
import { cn } from "@/lib/utils";
import { workersApi } from "@/lib/workers/client";
import {
  displayName,
  formatAgo,
  runs,
  runsWith,
  workerHref,
  workerState,
} from "@/lib/workers/state";
import { useWorkers } from "@/lib/workers/use-workers";
import type { RemoveWorkerResponse, WorkerInfo, WorkersResponse } from "@apex/protocol/workers";

import { SettingsPageHeader } from "../settings/settings-page";
import { OrganizationSelect, PublicWorker, WorkerOrganization } from "./worker-organization";
import { StateBadge } from "./worker-state";

const IMAGE = "ghcr.io/daethalus/apexbuild";

const messageOf = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);
/** Whose Docker the worker gets: its socket on the machine, and the command that talks to it. */
const ENGINES = {
  docker: { label: "Docker", command: "docker", socket: "/var/run/docker.sock" },
  podman: { label: "Podman", command: "podman", socket: "/run/podman/podman.sock" },
} as const;
type Engine = keyof typeof ENGINES;

/** What starts the worker: the command in docs/deploy.md. Docker's own 10 s would cut the drain short. */
const startCommand = (engine: Engine, serverUrl: string, token: string) =>
  [
    `${ENGINES[engine].command} run -d --name apexbuild-worker`,
    "--restart unless-stopped --stop-timeout 60",
    `-v ${ENGINES[engine].socket}:/var/run/docker.sock`,
    `-e APEX_SERVER_URL=${serverUrl}`,
    `-e APEX_WORKER_TOKEN=${token}`,
    `${IMAGE} worker`,
  ].join(" \\\n  ");

function removedNotice(name: string, { failed, requeued }: RemoveWorkerResponse) {
  const parts = [`${name} was removed.`];
  if (failed) parts.push(`${runs(failed)} it was working on failed.`);
  if (requeued) parts.push(`${runs(requeued)} went back in the queue.`);
  return parts.join(" ");
}

/**
 * Server settings → Workers: the processes that run agents, on this server and
 * on other machines. Adding one shows the command that starts it, with its
 * token, once.
 */
export function WorkersScreen() {
  const { data, at: loadedAt, error, reload } = useWorkers();
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [organizationId, setOrganizationId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState<{ name: string; token: string } | null>(null);
  const [engine, setEngine] = useState<Engine>("docker");
  const [copied, setCopied] = useState(false);
  const [removing, setRemoving] = useState<WorkerInfo | null>(null);
  const [removePending, setRemovePending] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const command = added
    ? startCommand(engine, data?.serverUrl ?? window.location.origin, added.token)
    : "";

  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (adding || !name.trim()) return;
    setAdding(true);
    setActionError(null);
    setNotice(null);
    try {
      const { worker, token } = await workersApi.add(name.trim(), organizationId);
      setAdded({ name: worker.id, token });
      setEngine("docker");
      setCopied(false);
      setName("");
      setOrganizationId(null);
      reload();
    } catch (err) {
      setActionError(messageOf(err, "Could not add the worker."));
    } finally {
      setAdding(false);
    }
  };

  const copy = async () => {
    if (!added) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      // Clipboard access can be denied; the command stays selectable as text.
    }
  };

  const remove = async () => {
    if (!removing || removePending) return;
    setRemovePending(true);
    setActionError(null);
    setNotice(null);
    try {
      setNotice(removedNotice(removing.id, await workersApi.remove(removing.id)));
      reload();
    } catch (err) {
      setActionError(messageOf(err, "Could not remove the worker."));
    } finally {
      setRemovePending(false);
      setRemoving(null);
    }
  };

  return (
    <>
      <SettingsPageHeader slug="workers" />

      <div className="space-y-8">
        <p className="max-w-2xl text-muted-foreground text-sm">
          A worker takes queued replies and runs an agent for each, as many at once as you allow. Add
          one on another machine to run more agents at once, for one organization or for everybody.
          Open one to choose how it runs
          agents. It gets the model secrets and git tokens of the runs it takes, so it must be a machine you trust.
        </p>

        {error && (
          <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
            <span className="text-destructive">
              {data ? "Couldn't refresh" : "Couldn't load the workers"}: {error}
            </span>
            <Button className="ml-auto" onClick={reload} size="sm" variant="outline">
              <RefreshCwIcon />
              Retry
            </Button>
          </div>
        )}
        {actionError && (
          <p
            className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm"
            role="alert"
          >
            {actionError}
          </p>
        )}
        {notice && (
          <p aria-live="polite" className="rounded-lg border bg-muted/40 p-3 text-sm">
            {notice}
          </p>
        )}

        <form className="flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={(event) => void add(event)}>
          <div className="min-w-0 flex-1 space-y-1.5">
            <label className="font-medium text-sm" htmlFor="worker-name">
              Name
            </label>
            <Input
              autoComplete="off"
              id="worker-name"
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
              placeholder="build-box"
              value={name}
            />
          </div>
          <div className="min-w-0 space-y-1.5 sm:w-64">
            <label className="font-medium text-sm" htmlFor="worker-organization">
              Works for
            </label>
            {/* The select brings a hidden input, which would get the spacing too. */}
            <div>
              <OrganizationSelect
                disabled={adding || !data}
                id="worker-organization"
                onChange={setOrganizationId}
                organizations={data?.organizations ?? []}
                value={organizationId}
              />
            </div>
          </div>
          <Button disabled={adding || !name.trim()} type="submit">
            {adding ? <Spinner /> : <PlusIcon />}
            Add worker
          </Button>
        </form>

        {!data && !error && <p className="text-muted-foreground text-sm">Loading workers…</p>}
        {data && (
          <section aria-labelledby="workers-list" className="space-y-3">
            <h3 className="flex items-center gap-2 font-medium text-sm" id="workers-list">
              Workers
              <span className="text-muted-foreground tabular-nums">{data.workers.length}</span>
            </h3>
            {data.workers.length ? (
              <ul className="divide-y rounded-xl border bg-card">
                {data.workers.map((worker) => (
                  <WorkerRow
                    key={worker.id}
                    now={loadedAt}
                    onRemove={() => setRemoving(worker)}
                    onSaved={reload}
                    organizations={data.organizations}
                    worker={worker}
                  />
                ))}
              </ul>
            ) : (
              <div className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
                No workers yet. Replies wait in the queue until you add one.
              </div>
            )}
          </section>
        )}
      </div>

      <Dialog onOpenChange={(open) => !open && setAdded(null)} open={added !== null}>
        {added && (
          <DialogContent className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>Start {added.name}</DialogTitle>
              <DialogDescription>
                Run this on the worker&apos;s machine. The token in it is shown only this once: the
                server keeps just its hash.
              </DialogDescription>
            </DialogHeader>
            <div aria-label="The machine has" className="flex w-fit items-center rounded-lg border p-0.5" role="group">
              {(Object.keys(ENGINES) as Engine[]).map((name) => (
                <Button
                  aria-pressed={engine === name}
                  className={cn("h-6", engine === name && "bg-muted text-foreground")}
                  key={name}
                  onClick={() => {
                    setEngine(name);
                    setCopied(false);
                  }}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {ENGINES[name].label}
                </Button>
              ))}
            </div>
            <div className="flex min-w-0 items-start gap-2">
              <pre className="min-w-0 flex-1 select-all whitespace-pre-wrap break-all rounded-lg border bg-muted/40 p-3 font-mono text-xs">
                {command}
              </pre>
              <Button
                aria-label={copied ? "Copied" : "Copy the command"}
                onClick={() => void copy()}
                size="icon"
                type="button"
                variant="outline"
              >
                {copied ? <CheckIcon className="text-emerald-600 dark:text-emerald-400" /> : <CopyIcon />}
              </Button>
            </div>
            <p className={cn("text-xs", copied ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")}>
              {copied
                ? "Copied to the clipboard."
                : "The machine must be able to reach the address in the command. Use each token for one worker only."}
            </p>
            <p className="text-muted-foreground text-xs">
              It lets the worker, not the agents, control {ENGINES[engine].label} on that machine: it
              starts a container of its own for each run.
            </p>
            <DialogFooter>
              <DialogClose render={<Button />}>Done</DialogClose>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && !removePending && setRemoving(null)} open={removing !== null}>
        {removing && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove {removing.id}?</DialogTitle>
              <DialogDescription>
                {removing.active > 0 && `It is working on ${runs(removing.active)}. `}
                Runs it has started fail, and their replies stay cut off. Runs it has not started go
                back in the queue. Its token stops working at once.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button disabled={removePending} onClick={() => void remove()} variant="destructive">
                {removePending && <Spinner />}
                Remove worker
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function WorkerRow({
  worker,
  organizations,
  now,
  onRemove,
  onSaved,
}: {
  worker: WorkerInfo;
  /** What it can be given to: every organization of the server. */
  organizations: WorkersResponse["organizations"];
  now: number;
  onRemove: () => void;
  /** Its organization was changed: refresh the list. */
  onSaved: () => void;
}) {
  const { lastSeenAt } = worker;
  const state = workerState(worker);
  const how = runsWith(worker);
  const message = state === "preparing" || state === "problem" ? worker.status?.message : undefined;
  const slots = worker.settings?.slots ?? worker.slots;
  return (
    // The whole row opens the worker; what can be clicked in it lies above that link.
    <li className="relative flex flex-col gap-1.5 px-4 py-3 transition-colors hover:bg-muted/50 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            className="min-w-0 truncate font-medium text-sm after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-ring focus-visible:after:-outline-offset-2"
            href={workerHref(worker.id)}
          >
            {displayName(worker)}
          </Link>
          <StateBadge state={state} />
          {worker.builtIn ? (
            <PublicWorker />
          ) : (
            <span className="relative z-10 inline-flex min-w-0">
              <WorkerOrganization onSaved={onSaved} organizations={organizations} worker={worker} />
            </span>
          )}
        </div>
        {(how || message) && (
          <p className="text-muted-foreground text-xs tabular-nums">
            {how}
            {state === "offline" && worker.settings?.enabled === false && " · turned off"}
            {how && message && " · "}
            {message && (
              <span className={cn("break-words", state === "problem" && "text-destructive")}>{message}</span>
            )}
          </p>
        )}
      </div>
      <div className="flex h-7 shrink-0 items-center gap-x-3 text-muted-foreground text-xs tabular-nums">
        {!!worker.settings?.priority && (
          <span title="The worker with the highest priority goes first">priority {worker.settings.priority}</span>
        )}
        {slots !== null && (
          <span title="Runs in progress, then the most it takes at once">
            <span className="text-foreground">{worker.active}</span> / {slots} runs
          </span>
        )}
        {lastSeenAt ? (
          <span title={new Date(lastSeenAt).toLocaleString()}>
            seen {formatAgo(Date.parse(lastSeenAt), now)}
          </span>
        ) : (
          <span>{worker.builtIn ? "not running" : "never connected"}</span>
        )}
        {worker.builtIn ? (
          <span className="ml-auto size-6 sm:ml-0" />
        ) : (
          <Button
            aria-label={`Remove ${worker.id}`}
            className="relative z-10 -mr-1 ml-auto text-muted-foreground hover:text-foreground sm:ml-0"
            onClick={onRemove}
            size="icon-sm"
            title="Remove this worker"
            variant="ghost"
          >
            <Trash2Icon />
          </Button>
        )}
        <ChevronRightIcon className="size-4 shrink-0" />
      </div>
    </li>
  );
}
