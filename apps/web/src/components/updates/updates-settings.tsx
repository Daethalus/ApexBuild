import { TriangleAlertIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { SaveBar, type SaveStatus, submitOnSave } from "@/components/settings/save-bar";
import { SettingsPageHeader } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import Link from "@/lib/link";
import { updatesApi } from "@/lib/updates/client";
import { toLocalTime, toUtcMinute } from "@/lib/updates/time";
import { usePoll } from "@/lib/use-poll";
import { cn } from "@/lib/utils";
import { runs, workerHref } from "@/lib/workers/state";
import type { Build, Updates, UpdateWorker } from "@apex/protocol/updates";

const REPOSITORY = "https://github.com/Daethalus/ApexBuild";

const messageOf = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);
/** A build's name without what all of them begin with: the commit. */
const commitOf = (build: string) => build.replace(/^sha-/, "");
const dateOf = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Often while something happens that is worth watching. */
const pause = (data: Updates | null) => (data?.workers.some(({ update }) => update) ? 2_000 : 10_000);

/** Server settings → Updates: the build of this server, and how far its workers are with following it. */
export function UpdatesSettings() {
  const { data, error, reload, put } = usePoll(updatesApi.get, pause);
  const show = useCallback((next: Updates) => put(() => next), [put]);

  // The server is another build now, and this page still the old one's.
  const build = data?.current?.id;
  const first = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!build) return;
    first.current ??= build;
    if (first.current !== build) window.location.reload();
  }, [build]);

  return (
    <>
      <SettingsPageHeader slug="updates" />
      {error && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {data ? "Couldn't refresh" : "Couldn't load the versions"}: {error}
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
            Loading the versions…
          </p>
        )
      ) : !data.current ? (
        <p className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
          This server wasn&apos;t started from a published image of ApexBuild, so its workers can&apos;t follow it. Update
          them the way they were made.
        </p>
      ) : (
        <div className="space-y-10">
          <ServerSection current={data.current} />
          <WorkersSection current={data.current.id} data={data} onChange={show} />
          <TimeForm data={data} onSaved={show} />
        </div>
      )}
    </>
  );
}

function ServerSection({ current }: { current: Build }) {
  return (
    <section aria-labelledby="updates-server" className="space-y-3">
      <h3 className="font-medium text-sm" id="updates-server">
        This server
      </h3>
      <div className="space-y-2 rounded-xl border bg-card p-4 text-sm">
        <p>
          Version{" "}
          <a
            className="font-mono underline-offset-2 hover:underline"
            href={`${REPOSITORY}/commit/${commitOf(current.id)}`}
            rel="noreferrer"
            target="_blank"
          >
            {commitOf(current.id)}
          </a>
          , built {dateOf(current.builtAt)}
        </p>
        <p className="text-muted-foreground text-xs">
          It is updated by what runs it, for example Coolify. Its workers then follow by themselves.
        </p>
      </div>
    </section>
  );
}

const Problem = ({ children }: { children: ReactNode }) => (
  <p className="flex gap-2 text-destructive text-sm" role="alert">
    <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
    <span className="min-w-0 break-words">{children}</span>
  </p>
);

/** What a worker is at, in a person's words. `time`: from when on a busy one stops for it. */
function progressOf(
  { version, update, active, online }: UpdateWorker,
  current: string,
  time: string
): { text: string; bad?: boolean; busy?: boolean } {
  if (version?.build === current) return { text: "Same version as the server" };
  if (update?.state === "failed") return { text: `The update failed: ${update.message ?? "it didn't say why."}`, bad: true };
  if (update?.state === "downloading") return { text: "Downloading the new version", busy: true };
  if (update?.state === "waiting") {
    return { text: active ? `Takes no new runs, waiting for ${runs(active)} to end` : "Takes no new runs", busy: true };
  }
  if (update?.state === "replacing") return { text: "Starting the new version", busy: true };
  if (!version) return { text: "Doesn't say its version. Update it by hand once, then it can follow." };
  if (version.reason) return { text: `Another version. ${version.reason}` };
  if (!online) return { text: "Another version. It updates when it is online again." };
  return {
    text: active
      ? `Another version. It updates as soon as it has no runs, and from ${time} on takes no new ones for that.`
      : "Another version. It updates in a moment.",
  };
}

function WorkersSection({ data, current, onChange }: { data: Updates; current: string; onChange: (next: Updates) => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { workers, settings } = data;
  const time = toLocalTime(settings.minute);
  const behind = workers.filter(({ version }) => version?.updatable && version.build !== current);
  const idle = behind.filter(({ update }) => !update || update.state === "failed");

  const start = async () => {
    setPending(true);
    setError(null);
    try {
      onChange(await updatesApi.start());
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
        {idle.length > 0 && (
          <Button
            disabled={pending}
            onClick={() => void start()}
            size="sm"
            title="Busy ones stop taking new runs. None is cut off."
            variant="outline"
          >
            {pending && <Spinner />}
            Update now
          </Button>
        )}
      </div>
      {error && <Problem>{error}</Problem>}
      {workers.length ? (
        <ul className="divide-y rounded-xl border bg-card">
          {workers.map((worker) => {
            const { text, bad, busy } = progressOf(worker, current, time);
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

function TimeForm({ data, onSaved }: { data: Updates; onSaved: (next: Updates) => void }) {
  const stored = toLocalTime(data.settings.minute);
  /** Null: nothing was edited, so what is stored is shown. */
  const [draft, setDraft] = useState<string | null>(null);
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const dirty = draft !== null && draft !== stored;

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dirty || status === "saving") return;
    const minute = toUtcMinute(draft);
    if (minute === null) return setError("Enter the time, for example 05:00.");
    setStatus("saving");
    setError(null);
    try {
      onSaved(await updatesApi.save({ minute }));
      setDraft(null);
      setStatus("saved");
    } catch (err) {
      setError(messageOf(err, "The time couldn't be saved."));
      setStatus("idle");
    }
  };

  return (
    <form className="space-y-6" onKeyDown={submitOnSave} onSubmit={(event) => void save(event)}>
      <div className="space-y-1.5">
        <label className="font-medium text-sm" htmlFor="updates-time">
          Busy workers update from
        </label>
        <div>
          <Input
            aria-describedby="updates-time-description"
            className="w-32"
            disabled={status === "saving"}
            id="updates-time"
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
              setStatus("idle");
            }}
            type="time"
            value={draft ?? stored}
          />
        </div>
        <p className="max-w-2xl text-muted-foreground text-xs" id="updates-time-description">
          In your browser&apos;s time zone. A worker without runs updates at once. A busy one goes on as always until this
          time, and then takes no new runs until its last one is over. No run is ever cut off.
        </p>
      </div>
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
