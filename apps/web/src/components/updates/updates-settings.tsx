import { CircleCheckIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { SaveBar, type SaveStatus, submitOnSave } from "@/components/settings/save-bar";
import { SettingsPageHeader } from "@/components/settings/settings-page";
import { Toggle } from "@/components/settings/toggle";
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
import { updatesApi } from "@/lib/updates/client";
import { toLocalTime, toUtcMinute } from "@/lib/updates/time";
import { usePoll } from "@/lib/use-poll";
import { cn } from "@/lib/utils";
import { formatAgo, runs, workerHref } from "@/lib/workers/state";
import { type Build, isNewer, type Updates, type UpdateSettingsPatch, type UpdateWorker } from "@apex/protocol/updates";

const REPOSITORY = "https://github.com/Daethalus/ApexBuild";

const messageOf = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);
/** A build's name without what all of them begin with: the commit. */
const commitOf = (build: string) => build.replace(/^sha-/, "");
const dateOf = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const underWay = ({ server }: Updates) => server?.state === "copying" || server?.state === "restarting";

/** Often while something happens that is worth watching. */
const pause = (data: Updates | null) => (data && (underWay(data) || data.workers.some(({ update }) => update)) ? 2_000 : 10_000);

/**
 * Server settings → Updates: the build of this server, a newer one, how it gets
 * that, and how far the workers are with following it.
 */
export function UpdatesSettings() {
  const { data, at, error, reload, put } = usePoll(updatesApi.get, pause);
  const show = useCallback((next: Updates) => put(() => next), [put]);

  // The server is another build now, and this page still the old one's.
  const build = data?.current?.id;
  const first = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!build) return;
    first.current ??= build;
    if (first.current !== build) window.location.reload();
  }, [build]);

  // While it restarts there is no answer, which is no error.
  const gone = !!data && data.server?.state === "restarting";
  return (
    <>
      <SettingsPageHeader slug="updates" />
      {error && !gone && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {data ? "Couldn't refresh" : "Couldn't load the updates"}: {error}
          </p>
          <Button onClick={reload} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      )}
      {data ? (
        <div className="space-y-10">
          <ServerSection data={data} now={at} onChange={show} />
          {data.current && (
            <>
              <SettingsForm data={data} onSaved={show} />
              <WorkersSection data={data} onChange={show} />
            </>
          )}
        </div>
      ) : (
        !error && (
          <p className="flex items-center gap-2 text-muted-foreground text-sm">
            <Spinner />
            Loading the updates…
          </p>
        )
      )}
    </>
  );
}

function BuildName({ build }: { build: Build }) {
  return (
    <>
      <a
        className="font-mono underline-offset-2 hover:underline"
        href={`${REPOSITORY}/commit/${commitOf(build.id)}`}
        rel="noreferrer"
        target="_blank"
      >
        {commitOf(build.id)}
      </a>
      , built {dateOf(build.builtAt)}
    </>
  );
}

function ServerSection({ data, now, onChange }: { data: Updates; now: number; onChange: (next: Updates) => void }) {
  const { current, newest, server, checkedAt, checkError, settings } = data;
  const [pending, setPending] = useState<"check" | "start" | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = underWay(data);
  const available = current && newest && isNewer(newest, current) ? newest : null;

  const run = async (what: "check" | "start") => {
    setPending(what);
    setError(null);
    try {
      onChange(await (what === "check" ? updatesApi.check() : updatesApi.start("server")));
    } catch (err) {
      setError(messageOf(err, "That didn't work."));
    } finally {
      setPending(null);
      setAsking(false);
    }
  };

  if (!current) {
    return (
      <p className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
        This server wasn&apos;t started from a published image of ApexBuild, so there is no newer version to compare it
        with. Update it the way it was made.
      </p>
    );
  }

  let state: ReactNode;
  if (server?.state === "copying") {
    state = <Progress>Copying the database first, so that you can go back…</Progress>;
  } else if (server?.state === "restarting") {
    state = <Progress>Restarting with the newer version. This page comes back by itself.</Progress>;
  } else if (available) {
    state = (
      <p>
        <span className="font-medium">A newer version is there:</span> <BuildName build={available} />.{" "}
        <a
          className="underline underline-offset-2"
          href={`${REPOSITORY}/compare/${commitOf(current.id)}...${commitOf(available.id)}`}
          rel="noreferrer"
          target="_blank"
        >
          What changed
        </a>
      </p>
    );
  } else if (checkedAt && !checkError) {
    state = (
      <p className="flex items-center gap-2">
        <CircleCheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        This is the newest version.
      </p>
    );
  } else {
    state = <p className="text-muted-foreground">Nobody has looked for a newer version yet.</p>;
  }

  return (
    <section aria-labelledby="updates-server" className="space-y-3">
      <h3 className="font-medium text-sm" id="updates-server">
        This server
      </h3>
      <div className="space-y-3 rounded-xl border bg-card p-4 text-sm">
        <p className="text-muted-foreground">
          Version <span className="text-foreground"><BuildName build={current} /></span>
        </p>
        <div aria-live="polite">{state}</div>
        {server?.state === "failed" && (
          <Problem>
            The update to {commitOf(server.build)} failed: {server.error}
          </Problem>
        )}
        {server?.state === "done" && server.copy && server.finishedAt && (
          <p className="break-words text-muted-foreground text-xs">
            Updated from {commitOf(server.from)} {formatAgo(Date.parse(server.finishedAt), now)}. The database from before is in{" "}
            <code className="font-mono">{server.copy}</code>.
          </p>
        )}
        {checkError && <Problem>Couldn&apos;t look for a newer version. {checkError}</Problem>}
        {error && <Problem>{error}</Problem>}
        {available && !busy && !settings.restartUrl && (
          <p className="text-muted-foreground">To update from here, say below how this server is restarted.</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {available && !busy && (
            <Button disabled={!settings.restartUrl || pending !== null} onClick={() => setAsking(true)} size="sm">
              Update now
            </Button>
          )}
          <Button disabled={busy || pending !== null} onClick={() => void run("check")} size="sm" variant="outline">
            {pending === "check" ? <Spinner /> : <RefreshCwIcon />}
            Look for updates
          </Button>
          {checkedAt && (
            <span className="text-muted-foreground text-xs" title={dateOf(checkedAt)}>
              looked {formatAgo(Date.parse(checkedAt), now)}
            </span>
          )}
        </div>
      </div>

      <Dialog onOpenChange={(open) => !open && pending === null && setAsking(false)} open={asking}>
        {asking && available && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Update this server?</DialogTitle>
              <DialogDescription>
                The database is copied, then the server restarts and is away for a moment. Runs on the built-in worker
                end; those on other workers go on. The workers then follow one by one, each after its last run.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button disabled={pending !== null} onClick={() => void run("start")}>
                {pending === "start" && <Spinner />}
                Update now
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}

const Progress = ({ children }: { children: ReactNode }) => (
  <p className="flex items-center gap-2">
    <Spinner />
    {children}
  </p>
);

const Problem = ({ children }: { children: ReactNode }) => (
  <p className="flex gap-2 text-destructive" role="alert">
    <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
    <span className="min-w-0 break-words">{children}</span>
  </p>
);

type Draft = { automatic: boolean; time: string; restartUrl: string; restartToken: string };

const draftOf = ({ settings }: Updates): Draft => ({
  automatic: settings.automatic,
  time: toLocalTime(settings.minute),
  restartUrl: settings.restartUrl ?? "",
  restartToken: "",
});

function SettingsForm({ data, onSaved }: { data: Updates; onSaved: (next: Updates) => void }) {
  const { settings, coolifyResource } = data;
  /** Null: nothing was edited, so what is stored is shown. */
  const [draft, setDraft] = useState<Draft | null>(null);
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const stored = draftOf(data);
  const shown = draft ?? stored;
  const dirty = JSON.stringify(shown) !== JSON.stringify(stored);
  const saving = status === "saving";
  const edit = (change: Partial<Draft>) => {
    setDraft({ ...shown, ...change });
    setError(null);
    setStatus("idle");
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dirty || saving) return;
    const minute = toUtcMinute(shown.time);
    if (minute === null) return setError("Enter the time, for example 05:00.");
    const patch: UpdateSettingsPatch = {
      ...(shown.automatic !== stored.automatic && { automatic: shown.automatic }),
      ...(shown.time !== stored.time && { minute }),
      ...(shown.restartUrl !== stored.restartUrl && { restartUrl: shown.restartUrl.trim() || null }),
      ...(shown.restartToken && { restartToken: shown.restartToken }),
    };
    setStatus("saving");
    setError(null);
    try {
      onSaved(await updatesApi.save(patch));
      setDraft(null);
      setStatus("saved");
    } catch (err) {
      setError(messageOf(err, "The settings couldn't be saved."));
      setStatus("idle");
    }
  };

  return (
    <form className="space-y-6" onKeyDown={submitOnSave} onSubmit={(event) => void save(event)}>
      <fieldset className="space-y-4" disabled={saving}>
        <legend className="mb-3 font-medium text-sm">How it updates</legend>
        <Toggle
          checked={shown.automatic}
          description="Looks for a newer version each day and updates to it. The workers follow, each after its last run: no run is cut off on them."
          disabled={saving}
          id="updates-automatic"
          label="Update automatically"
          onChange={(automatic) => edit({ automatic })}
        />
        <Field
          description="In your browser's time zone. Choose a time after your daily backup."
          id="updates-time"
          label="Each day at"
        >
          <Input
            aria-describedby="updates-time-description"
            className="w-32"
            disabled={!shown.automatic}
            id="updates-time"
            onChange={(event) => edit({ time: event.target.value })}
            type="time"
            value={shown.time}
          />
        </Field>
        <Field
          description="A request to this address has to pull the image ghcr.io/daethalus/apexbuild:latest and start this server again. A server can't do that itself."
          id="updates-url"
          label="Restart address"
        >
          <Input
            aria-describedby="updates-url-description"
            autoComplete="off"
            id="updates-url"
            onChange={(event) => edit({ restartUrl: event.target.value })}
            placeholder={`https://coolify.example.com/api/v1/services/${coolifyResource ?? "…"}/restart?latest=true`}
            spellCheck={false}
            value={shown.restartUrl}
          />
          {coolifyResource && (
            <p className="mt-1.5 break-words text-muted-foreground text-xs">
              This server runs in Coolify. The address is your Coolify&apos;s, followed by{" "}
              <code className="font-mono">/api/v1/services/{coolifyResource}/restart?latest=true</code>. It has to work from
              inside this server&apos;s container, and Coolify&apos;s API has to be on: Settings → Advanced there.
            </p>
          )}
        </Field>
        <Field
          description={
            settings.restartTokenHint
              ? `One that ends with ${settings.restartTokenHint} is stored. Leave this empty to keep it.`
              : "Sent with the request, stored encrypted. In Coolify, create it under Keys & Tokens with the permission “deploy” alone."
          }
          id="updates-token"
          label="Token"
        >
          <Input
            aria-describedby="updates-token-description"
            autoComplete="new-password"
            id="updates-token"
            onChange={(event) => edit({ restartToken: event.target.value })}
            type="password"
            value={shown.restartToken}
          />
        </Field>
      </fieldset>
      <SaveBar
        dirty={dirty}
        error={error}
        onDiscard={() => {
          setDraft(null);
          setError(null);
        }}
        onIdle={() => setStatus("idle")}
        status={status}
      />
    </form>
  );
}

function Field({ id, label, description, children }: { id: string; label: string; description: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label className="font-medium text-sm" htmlFor={id}>
        {label}
      </label>
      <div>{children}</div>
      <p className="text-muted-foreground text-xs" id={`${id}-description`}>
        {description}
      </p>
    </div>
  );
}

/** What a worker is at, in a person's words. */
function progressOf({ version, update, active, online }: UpdateWorker, current: string): { text: string; bad?: boolean; busy?: boolean } {
  if (version?.build === current) return { text: "Same version as the server" };
  if (update?.state === "failed") return { text: `The update failed: ${update.message ?? "it didn't say why."}`, bad: true };
  if (update?.state === "downloading") return { text: "Downloading the new version", busy: true };
  if (update?.state === "waiting") {
    return { text: active ? `Takes no new runs, waiting for ${runs(active)} to end` : "Takes no new runs", busy: true };
  }
  if (update?.state === "replacing") return { text: "Starting the new version", busy: true };
  if (!version) return { text: "Doesn't say its version. Update it by hand once, then it can follow." };
  if (version.reason) return { text: `Another version. ${version.reason}` };
  return { text: online ? "Another version" : "Another version. It is offline." };
}

function WorkersSection({ data, onChange }: { data: Updates; onChange: (next: Updates) => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = data.current!.id;
  const { workers, workersFollow } = data;
  const behind = workers.filter(({ version }) => version?.updatable && version.build !== current);
  const failed = behind.some(({ update }) => update?.state === "failed");

  const start = async () => {
    setPending(true);
    setError(null);
    try {
      onChange(await updatesApi.start("workers"));
    } catch (err) {
      setError(messageOf(err, "That didn't work."));
    } finally {
      setPending(false);
    }
  };

  return (
    <section aria-labelledby="updates-workers" className="space-y-3">
      <div className="flex min-h-7 items-center justify-between gap-3">
        <h3 className="font-medium text-sm" id="updates-workers">
          Workers
        </h3>
        {behind.length > 0 && (!workersFollow || failed) && (
          <Button disabled={pending} onClick={() => void start()} size="sm" variant="outline">
            {pending && <Spinner />}
            {failed ? "Try again" : "Update workers"}
          </Button>
        )}
      </div>
      <p className="max-w-2xl text-muted-foreground text-sm">
        Workers on other machines take this server&apos;s version, one at a time. The others take new runs meanwhile.
      </p>
      {error && <Problem>{error}</Problem>}
      {workers.length ? (
        <ul className="divide-y rounded-xl border bg-card">
          {workers.map((worker) => {
            const { text, bad, busy } = progressOf(worker, current);
            return (
              <li className="space-y-1 px-4 py-3 text-sm" key={worker.id}>
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <Link className="min-w-0 truncate font-medium hover:underline" href={workerHref(worker.id)}>
                    {worker.id}
                  </Link>
                  {worker.version && (
                    <span className="font-mono text-muted-foreground text-xs">{commitOf(worker.version.build)}</span>
                  )}
                </div>
                <p className={cn("flex items-center gap-2 break-words text-xs", bad ? "text-destructive" : "text-muted-foreground")}>
                  {busy && <Spinner className="size-3" />}
                  {text}
                </p>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
          There are none. The built-in worker is a part of this server.
        </p>
      )}
    </section>
  );
}
