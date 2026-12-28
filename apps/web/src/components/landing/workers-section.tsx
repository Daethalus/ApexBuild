import { Building2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { useCurrentUser } from "@/components/auth/current-user-provider";
import { Meter } from "@/components/ui/meter";
import { FILL, level } from "@/components/usage/model-usage";
import { StateBadge } from "@/components/workers/worker-state";
import { useAppMode } from "@/lib/app-mode";
import Link from "@/lib/link";
import { cn } from "@/lib/utils";
import { displayName, formatAgo, runsWith, workerHref, workerState } from "@/lib/workers/state";
import { sessionHref } from "@/lib/workspaces/links";
import type { OverviewWorker, OverviewWorkerSession } from "@apex/protocol/director";
import { formatBytes } from "@apex/protocol/files";

import { plural, relativeTime } from "./format";
import { SectionHeading } from "./section-heading";

/** The workers there for the user: how busy each one is, and the sessions it runs. */
export function WorkersSection({ workers }: { workers: OverviewWorker[] }) {
  const { user } = useCurrentUser();
  return (
    <section aria-labelledby="workers-heading" className="scroll-mt-20" id="workers">
      <SectionHeading
        action={
          user.serverAdmin && (
            <Link className="text-muted-foreground text-sm hover:text-foreground" href="/settings/workers">
              Manage workers
            </Link>
          )
        }
        description="Where your agents run, how busy each machine is and what it works on."
        id="workers-heading"
        title="Workers"
      />
      <ul className={cn("grid items-start gap-3", workers.length > 1 && "lg:grid-cols-2")}>
        {workers.map((worker) => (
          <WorkerCard key={worker.id} manageable={user.serverAdmin} worker={worker} />
        ))}
      </ul>
    </section>
  );
}

function WorkerCard({ worker, manageable }: { worker: OverviewWorker; manageable: boolean }) {
  const local = useAppMode() === "local";
  const { online, lastSeenAt, organization, sessions, otherRuns } = worker;
  const state = workerState(worker);
  const name = local ? "This computer" : displayName(worker);
  const message = state === "preparing" || state === "problem" ? worker.status?.message : undefined;
  return (
    <li aria-label={name} className="min-w-0 rounded-xl border bg-card">
      <div className="space-y-1 p-4 pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="min-w-0 truncate font-medium text-sm">
            {manageable ? (
              <Link className="hover:underline" href={local ? "/settings/workers" : workerHref(worker.id)}>
                {name}
              </Link>
            ) : (
              name
            )}
          </h3>
          <StateBadge state={state} />
          {organization && (
            <span
              className="inline-flex min-w-0 items-center gap-1 text-muted-foreground text-xs"
              title="It takes only this organization's work."
            >
              <Building2Icon className="size-3 shrink-0" />
              <span className="truncate">{organization.name}</span>
            </span>
          )}
          {!online && (
            <span className="ml-auto text-muted-foreground text-xs tabular-nums">
              {lastSeenAt ? (
                <span title={new Date(lastSeenAt).toLocaleString()}>
                  seen {formatAgo(Date.parse(lastSeenAt), Date.now())}
                </span>
              ) : worker.builtIn ? (
                "not running"
              ) : (
                "never connected"
              )}
            </span>
          )}
        </div>
        <p className="text-muted-foreground text-xs">
          {[runsWith(worker), keeps(worker)].filter(Boolean).join(" · ")}
        </p>
        {message && (
          <p className={cn("break-words text-xs", state === "problem" ? "text-destructive" : "text-muted-foreground")}>
            {message}
          </p>
        )}
      </div>
      {online && <Usage worker={worker} />}
      {(online || sessions.length > 0 || otherRuns > 0) && (
        <div className="border-t px-4 py-3">
          <h4 className="font-medium text-muted-foreground text-xs">Running sessions</h4>
          {sessions.length > 0 && (
            <ul className="mt-1.5 max-h-60 space-y-1 overflow-y-auto">
              {sessions.map((session) => (
                <SessionRow key={session.id} session={session} />
              ))}
            </ul>
          )}
          {otherRuns > 0 && (
            <p className="mt-1.5 text-muted-foreground text-xs">
              {plural(otherRuns, sessions.length ? "more session" : "session")} of other people
            </p>
          )}
          {!sessions.length && !otherRuns && <p className="mt-1.5 text-muted-foreground text-sm">None right now.</p>}
        </div>
      )}
    </li>
  );
}

/** The disk space its sessions' files and copies of repositories take. Null when it keeps none or hasn't said. */
function keeps({ sessionData }: OverviewWorker): string | null {
  const bytes = (sessionData?.bytes ?? 0) + (sessionData?.copies?.bytes ?? 0);
  return bytes ? `${formatBytes(bytes)} of session files` : null;
}

function Usage({ worker }: { worker: OverviewWorker }) {
  const { active, load, settings } = worker;
  const memory = load?.memory;
  return (
    <div className="grid grid-cols-3 gap-4 px-4 pb-4">
      {/* Full is what the slots are for, so they are never a warning. */}
      <Use fill={FILL.normal} label="Runs" percent={(100 * active) / settings.slots}>
        {active} / {settings.slots}
      </Use>
      <Use label="CPU" percent={load?.cpuPercent}>
        {load?.cpuPercent}%
      </Use>
      <Use
        label="Memory"
        percent={memory && (100 * memory.usedBytes) / memory.totalBytes}
        title={memory && `${formatBytes(memory.usedBytes)} of ${formatBytes(memory.totalBytes)}`}
      >
        {memory && `${Math.round((100 * memory.usedBytes) / memory.totalBytes)}%`}
      </Use>
    </div>
  );
}

/** How much of one thing is in use. Without `percent` it isn't known. */
function Use({
  label,
  percent,
  fill,
  title,
  children,
}: {
  label: string;
  percent: number | undefined;
  fill?: string;
  title?: string;
  children: ReactNode;
}) {
  const known = percent !== undefined;
  return (
    <div className="min-w-0 space-y-1.5" title={known ? title : "Not known"}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="truncate font-medium tabular-nums">{known ? children : "–"}</span>
      </div>
      {known ? (
        <Meter fillClassName={fill ?? FILL[level({ percent })]} label={label} percent={percent} />
      ) : (
        <div className="h-1.5 rounded-full bg-muted" />
      )}
    </div>
  );
}

function SessionRow({ session: { id, title, workspace, status, since } }: { session: OverviewWorkerSession }) {
  return (
    <li className="flex min-w-0 items-center gap-2 text-sm">
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", status === "running" ? "bg-sky-500" : "bg-muted-foreground/50")}
      />
      <Link className="min-w-0 truncate hover:underline" href={sessionHref(id)}>
        {title}
      </Link>
      <span className="ml-auto max-w-32 shrink-0 truncate pl-2 text-muted-foreground text-xs">
        {workspace?.name ?? "Director"}
      </span>
      <span className="shrink-0 text-muted-foreground text-xs tabular-nums" title={new Date(since).toLocaleString()}>
        {status === "starting" ? "starting" : relativeTime(since)}
      </span>
    </li>
  );
}
