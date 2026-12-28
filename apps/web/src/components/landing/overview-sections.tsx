import {
  ActivityIcon,
  ArrowRightIcon,
  CircleDashedIcon,
  CircleXIcon,
  ListTodoIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  SparklesIcon,
  type LucideIcon,
} from "lucide-react";
import Link from "@/lib/link";

import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { inboxHref, sessionHref, workspaceHome } from "@/lib/workspaces/links";
import type { PlatformOverview } from "@apex/protocol/director";

import { initials, relativeTime, roleLabel, totalTasks } from "./format";

/** What the account's workspaces are doing, at a glance (docs/directors.md §7). */
export function OverviewSections({ overview }: { overview: PlatformOverview }) {
  const { totals, workspaces, recentSessions } = overview;
  return (
    <>
      <section aria-labelledby="overview-heading" className="scroll-mt-20" id="overview">
        <SectionHeading
          description="What your workspaces are doing right now."
          id="overview-heading"
          title="Overview"
        />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
          <StatCard
            hint={`${totals.queuedRuns} queued`}
            icon={ActivityIcon}
            label="Active runs"
            tone="bg-sky-500/10 text-sky-500"
            value={totals.activeRuns}
          />
          <StatCard
            hint="Waiting for a worker"
            icon={CircleDashedIcon}
            label="Queued runs"
            tone="bg-muted text-muted-foreground"
            value={totals.queuedRuns}
          />
          <StatCard
            hint="Across your workspaces"
            icon={CircleXIcon}
            label="Failed runs · 24h"
            tone="bg-destructive/10 text-destructive"
            value={totals.failedRuns24h}
          />
          <StatCard
            hint="Waiting on you"
            icon={ListTodoIcon}
            label="Tasks in review"
            tone="bg-violet-500/10 text-violet-500"
            value={totals.tasksInReview}
          />
        </div>
      </section>

      <section aria-labelledby="activity-heading" className="scroll-mt-20" id="activity">
        <SectionHeading
          description="Runs, tasks and unread mail in each workspace."
          id="activity-heading"
          title="Workspace activity"
        />
        <div className="overflow-hidden rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Workspace</TableHead>
                <TableHead className="text-right">Sessions</TableHead>
                <TableHead className="text-right">Active runs</TableHead>
                <TableHead className="text-right">Failed 24h</TableHead>
                <TableHead className="text-right">Tasks</TableHead>
                <TableHead className="text-right">Unread</TableHead>
                <TableHead className="w-8" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {workspaces.map((workspace) => (
                <TableRow key={workspace.id}>
                  <TableCell>
                    <Link
                      className="flex items-center gap-2.5"
                      href={workspaceHome(workspace.slug)}
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted font-medium text-[10px]">
                        {initials(workspace.name)}
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{workspace.name}</span>
                        <span className="block text-muted-foreground text-xs">
                          {roleLabel(workspace.role)}
                        </span>
                      </span>
                    </Link>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{workspace.sessions}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {workspace.activeRuns > 0 ? (
                      <Badge variant="secondary">{workspace.activeRuns}</Badge>
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {workspace.failedRuns24h > 0 ? (
                      <span className="font-medium text-destructive">{workspace.failedRuns24h}</span>
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    <span title={`${totalTasks(workspace.tasks)} tasks in total`}>
                      {workspace.tasks.in_review ?? 0} in review
                    </span>
                    <span className="ml-1 text-muted-foreground text-xs">
                      / {totalTasks(workspace.tasks)}
                    </span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {workspace.unreadInbox > 0 ? (
                      <Link
                        aria-label={`${workspace.unreadInbox} unread in ${workspace.name}`}
                        href={inboxHref({ workspace: workspace.slug })}
                      >
                        <Badge>{workspace.unreadInbox}</Badge>
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Link
                      aria-label={`Open ${workspace.name}`}
                      className="text-muted-foreground hover:text-foreground"
                      href={workspaceHome(workspace.slug)}
                    >
                      <ArrowRightIcon className="size-4" />
                    </Link>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>

      <section aria-labelledby="recent-heading" className="scroll-mt-20" id="recent">
        <SectionHeading
          description="The sessions you touched last, across all your workspaces and the director's."
          id="recent-heading"
          title="Recent sessions"
        />
        <ul className="divide-y overflow-hidden rounded-xl border bg-card">
          {recentSessions.length === 0 ? (
            <li className="px-5 py-8 text-center text-muted-foreground text-sm">
              No sessions yet. Start one from Sessions.
            </li>
          ) : (
            recentSessions.map((session) => {
              const state = sessionStatusMeta[session.status];
              const Icon = state.icon;
              return (
                <li key={session.id}>
                  <Link
                    className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/50"
                    href={sessionHref(session.id)}
                  >
                    <Icon className={cn("size-4 shrink-0", state.className)} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate font-medium text-sm">{session.title}</span>
                        <Badge className="ml-auto max-w-40 shrink-0 truncate" variant="outline">
                          {session.workspace ? (
                            session.workspace.name
                          ) : (
                            <>
                              <SparklesIcon aria-hidden />
                              Director
                            </>
                          )}
                        </Badge>
                      </span>
                      <span className="mt-0.5 block text-muted-foreground text-xs">
                        {state.label} · updated {relativeTime(session.updatedAt)}
                      </span>
                    </span>
                  </Link>
                </li>
              );
            })
          )}
        </ul>
      </section>

    </>
  );
}

function SectionHeading({
  id,
  title,
  description,
}: {
  id: string;
  title: string;
  description: string;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
      <div className="space-y-0.5">
        <h2 className="font-semibold text-lg tracking-tight" id={id}>
          {title}
        </h2>
        <p className="text-muted-foreground text-sm">{description}</p>
      </div>
    </div>
  );
}

function StatCard({
  label,
  value,
  hint,
  icon: Icon,
  tone,
}: {
  label: string;
  value: number;
  hint: string;
  icon: LucideIcon;
  tone: string;
}) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="font-medium text-muted-foreground text-xs">{label}</p>
        <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-md", tone)}>
          <Icon className="size-4" />
        </span>
      </div>
      <p className="mt-2 font-semibold text-2xl tabular-nums tracking-tight">{value}</p>
      <p className="mt-0.5 text-muted-foreground text-xs">{hint}</p>
    </div>
  );
}

const sessionStatusMeta: Record<
  PlatformOverview["recentSessions"][number]["status"],
  { label: string; icon: LucideIcon; className?: string }
> = {
  running: { label: "Running", icon: LoaderCircleIcon, className: "animate-spin text-sky-500" },
  queued: { label: "Queued", icon: CircleDashedIcon, className: "text-muted-foreground" },
  failed: { label: "Last run failed", icon: CircleXIcon, className: "text-destructive" },
  idle: { label: "Idle", icon: MessageSquareIcon, className: "text-muted-foreground" },
};
