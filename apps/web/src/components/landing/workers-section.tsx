import { Building2Icon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useCurrentUser } from "@/components/auth/current-user-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Meter } from "@/components/ui/meter";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FILL, level } from "@/components/usage/model-usage";
import { StateBadge } from "@/components/workers/worker-state";
import { useAppMode } from "@/lib/app-mode";
import Link from "@/lib/link";
import { cn } from "@/lib/utils";
import { displayName, formatAgo, runsWith, workerHref, workerState } from "@/lib/workers/state";
import { sessionHref } from "@/lib/workspaces/links";
import type { OverviewWorker } from "@apex/protocol/director";
import { formatBytes } from "@apex/protocol/files";
import type { WorkerLoad } from "@apex/protocol/worker-settings";

import { plural } from "./format";
import { SectionHeading } from "./section-heading";

/** The workers there for the user and how busy each one is. Clicking one shows the sessions it runs. */
export function WorkersSection({ workers }: { workers: OverviewWorker[] }) {
  const { user } = useCurrentUser();
  const [openId, setOpenId] = useState<string | null>(null);
  // The router (`@/router/keep-alive`) hides pages instead of unmounting them:
  // without this the dialog would be there again when the user comes back.
  useEffect(() => () => setOpenId(null), []);
  // From the latest list, so what the dialog shows stays current.
  const open = workers.find((worker) => worker.id === openId);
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
        description="Where your agents run and how busy each machine is. Click one to see its running sessions."
        id="workers-heading"
        title="Workers"
      />
      <ul className={cn("grid items-start gap-3", workers.length > 1 && "lg:grid-cols-2")}>
        {workers.map((worker) => (
          <WorkerCard key={worker.id} onOpen={() => setOpenId(worker.id)} worker={worker} />
        ))}
      </ul>
      <Dialog onOpenChange={(next) => !next && setOpenId(null)} open={open !== undefined}>
        {open && <WorkerSessions manageable={user.serverAdmin} worker={open} />}
      </Dialog>
    </section>
  );
}

const useWorkerName = (worker: OverviewWorker) => (useAppMode() === "local" ? "This computer" : displayName(worker));

function WorkerCard({ worker, onOpen }: { worker: OverviewWorker; onOpen: () => void }) {
  const { online, lastSeenAt, organization } = worker;
  const state = workerState(worker);
  const name = useWorkerName(worker);
  const message = state === "preparing" || state === "problem" ? worker.status?.message : undefined;
  return (
    // The whole box opens it. The button in it is for the keyboard and screen readers: its click comes up to here too.
    <li
      aria-label={name}
      className="min-w-0 cursor-pointer rounded-xl border bg-card transition-colors hover:bg-muted/50 has-focus-visible:outline-2 has-focus-visible:outline-ring"
      onClick={onOpen}
    >
      <div className="space-y-1 p-4 pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="min-w-0 truncate font-medium text-sm">
            <button aria-haspopup="dialog" className="cursor-pointer outline-none" type="button">
              {name}
            </button>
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
          <span className="ml-auto flex items-center gap-2 text-muted-foreground text-xs tabular-nums">
            {online ? null : lastSeenAt ? (
              <span title={new Date(lastSeenAt).toLocaleString()}>
                seen {formatAgo(Date.parse(lastSeenAt), Date.now())}
              </span>
            ) : worker.builtIn ? (
              "not running"
            ) : (
              "never connected"
            )}
            <ChevronRightIcon className="size-4 shrink-0" />
          </span>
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
  const gpus = load?.gpuPercents;
  // All together, like the CPU's cores.
  const gpuPercent = gpus && Math.round(gpus.reduce((sum, percent) => sum + percent, 0) / gpus.length);
  // A machine without one has nothing to say. Where runs get it, a number that is missing is worth showing.
  const hasGpu = gpus !== undefined || settings.gpu;
  return (
    <div className={cn("grid gap-x-4 gap-y-3 px-4 pb-4", hasGpu ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3")}>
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
      {hasGpu && (
        <Use
          label="GPU"
          percent={gpuPercent}
          title={gpus && gpus.length > 1 ? `${gpus.length} GPUs: ${gpus.map((percent) => `${percent}%`).join(", ")}` : undefined}
        >
          {gpuPercent}%
        </Use>
      )}
      <DiskUse disk={load?.disk} />
    </div>
  );
}

/** What the machine's disks read and write. Without a bar: nobody knows how much they could. */
function DiskUse({ disk }: { disk: WorkerLoad["disk"] }) {
  return (
    <div
      className="col-span-full flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs"
      title={disk ? "All disks of the machine together" : "Not known"}
    >
      <span className="text-muted-foreground">Disk</span>
      {disk ? (
        <span className="flex gap-4">
          <Rate bytes={disk.readBytesPerSecond} label="Read" />
          <Rate bytes={disk.writtenBytesPerSecond} label="Write" />
        </span>
      ) : (
        <span className="font-medium">–</span>
      )}
    </div>
  );
}

const Rate = ({ label, bytes }: { label: string; bytes: number }) => (
  <span className="whitespace-nowrap">
    <span className="text-muted-foreground">{label}</span>{" "}
    <span className="font-medium tabular-nums">{formatBytes(bytes)}/s</span>
  </span>
);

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

/** The sessions a worker runs now, in a table. */
function WorkerSessions({ worker, manageable }: { worker: OverviewWorker; manageable: boolean }) {
  const local = useAppMode() === "local";
  const name = useWorkerName(worker);
  const { sessions, otherRuns } = worker;
  // Focus on the first session would look as if it were chosen.
  const popup = useRef<HTMLDivElement>(null);
  return (
    <DialogContent className="sm:max-w-2xl" initialFocus={popup} ref={popup}>
      <DialogHeader>
        <DialogTitle className="flex min-w-0 items-center gap-2 pr-8">
          <span className="truncate">{name}</span>
          <StateBadge state={workerState(worker)} />
        </DialogTitle>
        <DialogDescription>The sessions it is running now.</DialogDescription>
      </DialogHeader>
      {sessions.length > 0 && (
        <div className="min-w-0 overflow-hidden rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Session</TableHead>
                <TableHead className="hidden sm:table-cell">Workspace</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Started</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sessions.map(({ id, title, workspace, status, since }) => (
                <TableRow key={id}>
                  {/* Takes the room the others leave, and cuts a long title. */}
                  <TableCell className="w-full max-w-0">
                    <Link className="block truncate font-medium hover:underline" href={sessionHref(id)} title={title}>
                      {title}
                    </Link>
                    <span className="block truncate text-muted-foreground text-xs sm:hidden">
                      {workspace?.name ?? "Director"}
                    </span>
                  </TableCell>
                  <TableCell className="hidden max-w-40 truncate text-muted-foreground sm:table-cell">
                    {workspace?.name ?? "Director"}
                  </TableCell>
                  <TableCell>
                    <span className="flex items-center gap-1.5">
                      <span
                        aria-hidden
                        className={cn("size-1.5 rounded-full", status === "running" ? "bg-sky-500" : "bg-muted-foreground/50")}
                      />
                      {status === "running" ? "Running" : "Starting"}
                    </span>
                  </TableCell>
                  <TableCell className="text-right text-muted-foreground tabular-nums" title={new Date(since).toLocaleString()}>
                    {formatAgo(Date.parse(since), Date.now())}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {otherRuns > 0 && (
        <p className="text-muted-foreground">
          {plural(otherRuns, sessions.length ? "more session" : "session")} of other people
        </p>
      )}
      {!sessions.length && !otherRuns && <p className="text-muted-foreground">No sessions right now.</p>}
      {manageable && (
        <DialogFooter>
          <Button
            nativeButton={false}
            render={<Link href={local ? "/settings/workers" : workerHref(worker.id)} />}
            variant="outline"
          >
            Worker settings
          </Button>
        </DialogFooter>
      )}
    </DialogContent>
  );
}
