import { CheckIcon, CopyIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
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
import { cn } from "@/lib/utils";
import { workersApi } from "@/lib/workers/client";
import type { RemoveWorkerResponse, WorkerInfo, WorkersResponse } from "@apex/protocol/workers";

import { SettingsPageHeader } from "../settings/settings-page";
import { OrganizationSelect, PublicWorker, WorkerOrganization } from "./worker-organization";

/** How often the page refreshes while it is visible. */
const POLL_MS = 3_000;
const IMAGE = "ghcr.io/daethalus/apexbuild";

const messageOf = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);
const displayName = (worker: WorkerInfo) => (worker.builtIn ? "Built-in worker" : worker.id);
const runs = (count: number) => (count === 1 ? "1 run" : `${count} runs`);

function formatAgo(at: number, now: number) {
  const s = Math.floor((now - at) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** What starts the worker: the command in docs/deploy.md. Docker's own 10 s would cut the drain short. */
const dockerCommand = (serverUrl: string, token: string) =>
  [
    "docker run -d --name apexbuild-worker",
    "--restart unless-stopped --stop-timeout 60",
    "--cap-drop ALL --security-opt no-new-privileges",
    `-e APEX_SERVER_URL=${serverUrl}`,
    `-e APEX_WORKER_TOKEN=${token}`,
    "-e APEX_LOCAL_SANDBOXED=true",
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
  const [data, setData] = useState<WorkersResponse | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [name, setName] = useState("");
  const [organizationId, setOrganizationId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState<{ name: string; command: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [removing, setRemoving] = useState<WorkerInfo | null>(null);
  const [removePending, setRemovePending] = useState(false);

  // Poll while the tab is visible; refresh as soon as it is shown again.
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      try {
        const next = await workersApi.list();
        if (!cancelled) {
          setData(next);
          setLoadedAt(Date.now());
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(messageOf(err, "Failed to load the workers"));
      } finally {
        inFlight = false;
      }
      if (!cancelled && !document.hidden) timer = setTimeout(load, POLL_MS);
    };
    const onVisibility = () => {
      if (!document.hidden) void load();
    };
    void load();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [reloadKey]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const reload = () => setReloadKey((key) => key + 1);

  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (adding || !name.trim()) return;
    setAdding(true);
    setActionError(null);
    setNotice(null);
    try {
      const { worker, token } = await workersApi.add(name.trim(), organizationId);
      setAdded({
        name: worker.id,
        command: dockerCommand(data?.serverUrl ?? window.location.origin, token),
      });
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
      await navigator.clipboard.writeText(added.command);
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
          A worker takes queued replies and runs an agent for each, up to its number of slots. Add
          one on another machine to run more agents at once, for one organization or for everybody.
          It gets the model secrets and git
          tokens of the runs it takes, so it must be a machine you trust.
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
            <div className="flex min-w-0 items-start gap-2">
              <pre className="min-w-0 flex-1 select-all whitespace-pre-wrap break-all rounded-lg border bg-muted/40 p-3 font-mono text-xs">
                {added.command}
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
            <div className="space-y-2 text-muted-foreground text-xs">
              <p>The container is the agents&apos; sandbox, so mount nothing into it.</p>
              <p>
                Using the shipped <code className="font-mono">compose.yaml</code>? Put only the token in{" "}
                <code className="font-mono">.env</code>, as{" "}
                <code className="break-all font-mono">APEX_WORKER_TOKEN</code>, together with{" "}
                <code className="break-all font-mono">COMPOSE_PROFILES=worker</code>.
              </p>
            </div>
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
  return (
    <li className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            worker.online ? "bg-emerald-500" : "bg-muted-foreground/40"
          )}
        />
        <span className="truncate font-medium text-sm">{displayName(worker)}</span>
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
          {worker.online ? "Online" : "Offline"}
        </span>
        {worker.builtIn ? (
          <PublicWorker />
        ) : (
          <WorkerOrganization onSaved={onSaved} organizations={organizations} worker={worker} />
        )}
      </div>
      <div className="flex h-7 shrink-0 items-center gap-x-3 text-muted-foreground text-xs tabular-nums">
        {worker.slots !== null && (
          <span title="Runs in progress, then the most it takes at once">
            <span className="text-foreground">{worker.active}</span> / {worker.slots} slots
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
          <span className="size-6" />
        ) : (
          <Button
            aria-label={`Remove ${worker.id}`}
            className="-mr-1 text-muted-foreground hover:text-foreground"
            onClick={onRemove}
            size="icon-sm"
            title="Remove this worker"
            variant="ghost"
          >
            <Trash2Icon />
          </Button>
        )}
      </div>
    </li>
  );
}
