import {
  BotIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  GaugeIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  HourglassIcon,
  LoaderCircleIcon,
  ServerIcon,
  SquareIcon,
  TriangleAlertIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import Link from "@/lib/link";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Meter } from "@/components/ui/meter";
import {
  contextPercent,
  currentContext,
  formatCost,
  formatTokens,
  sumUsage,
  TOKEN_KINDS,
} from "@/lib/sessions/usage";
import { cn } from "@/lib/utils";
import { workerName } from "@/lib/workers/state";
import { sessionHref, taskHref } from "@/lib/workspaces/links";

import type {
  CiRun,
  SessionCi,
  SessionPullRequest,
  SessionRepository,
} from "@apex/protocol/git";
import {
  type AgentSession,
  type AgentStatus,
  type RunStatus,
  type SessionRun,
  type Subagent,
  totalTokens,
} from "@apex/protocol/sessions";

import { ModelLogo, modelCompany } from "../agents/model-icon";
import { formatDuration, useNow } from "./elapsed";
import { UsageBreakdown } from "./usage-breakdown";

/** The manager's badge: its run's status, or waiting for its subagents. */
type ManagerStatus = AgentStatus | "waiting";

const statusMeta: Record<
  ManagerStatus,
  { label: string; icon: ReactNode; badge: string }
> = {
  running: {
    label: "Running",
    icon: <LoaderCircleIcon className="size-4 animate-spin text-sky-500" />,
    badge: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  },
  waiting: {
    label: "Waiting for subagents",
    icon: <HourglassIcon className="size-4 text-amber-500" />,
    badge: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  },
  completed: {
    label: "Done",
    icon: <CircleCheckIcon className="size-4 text-emerald-500" />,
    badge: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  queued: {
    label: "Queued",
    icon: <CircleDashedIcon className="size-4 text-muted-foreground" />,
    badge: "bg-muted text-muted-foreground",
  },
  failed: {
    label: "Failed",
    icon: <CircleXIcon className="size-4 text-destructive" />,
    badge: "bg-destructive/10 text-destructive",
  },
};

const subagentMeta: Record<
  RunStatus,
  { label: string; icon: ReactNode; badge: string }
> = {
  queued: {
    label: "Queued",
    icon: <CircleDashedIcon className="size-4 text-muted-foreground" />,
    badge: "bg-muted text-muted-foreground",
  },
  running: {
    label: "Running",
    icon: <LoaderCircleIcon className="size-4 animate-spin text-sky-500" />,
    badge: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  },
  completed: {
    label: "Done",
    icon: <CircleCheckIcon className="size-4 text-emerald-500" />,
    badge: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  cancelled: {
    label: "Cancelled",
    icon: <CircleSlashIcon className="size-4 text-muted-foreground" />,
    badge: "bg-muted text-muted-foreground",
  },
  failed: {
    label: "Failed",
    icon: <CircleXIcon className="size-4 text-destructive" />,
    badge: "bg-destructive/10 text-destructive",
  },
};

const pullRequestStateClass: Record<SessionPullRequest["state"], string> = {
  open: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  merged: "bg-violet-500/10 text-violet-600 dark:text-violet-400",
  closed: "bg-muted text-muted-foreground",
};

const isActive = (subagent: Subagent) =>
  subagent.status === "queued" || subagent.status === "running";

export function AgentPanel({
  agent,
  runs,
  repositories,
  subagents,
  open,
  collapsed,
  onClose,
  onCancelSubagent,
  onStopAll,
  stopping,
  pullBusy,
  pullNotes,
  onCreatePullRequest,
  onMergePullRequest,
  waitingForSubagents,
}: {
  /** Agent run details for the session; `null` when nothing has run yet. */
  agent: AgentSession | null;
  /** Every run of the session, for what it used in all. */
  runs: SessionRun[];
  /** Repositories and branches this session works on: the session detail's
   *  list, primary first. */
  repositories: SessionRepository[];
  /** Subagents spawned in this session, kept live by `subagent-updated`. */
  subagents: Subagent[];
  /** Overlay visibility below `lg`. */
  open: boolean;
  /** Hidden on `lg+` when true. */
  collapsed: boolean;
  onClose: () => void;
  onCancelSubagent?: (id: string) => void;
  onStopAll?: () => void;
  stopping?: boolean;
  /** The repository whose pull-request request is in flight. */
  pullBusy?: string | null;
  /** What to say under each repository card, by repository id. */
  pullNotes?: Record<string, { error?: string; info?: string }>;
  /**
   * Open a pull request from the repository's branch through the GitHub API.
   * Left out for a subagent's read-only session: its branch goes to the
   * manager's, not to a pull request.
   */
  onCreatePullRequest?: (repositoryId: string) => void;
  /** Merge the repository's pull request; conflicts start a subagent. */
  onMergePullRequest?: (repositoryId: string) => void;
  /**
   * The manager ended its turn while a subagent batch is outstanding: the
   * badge says "Waiting for subagents" rather than "Done".
   */
  waitingForSubagents?: boolean;
}) {
  const hasDetails =
    agent !== null || subagents.length > 0 || repositories.length > 0;
  return (
    <>
      {open && (
        <div
          aria-hidden
          className="fixed inset-0 z-40 bg-black/40 lg:hidden"
          onClick={onClose}
        />
      )}
      <aside
        aria-label="Session details"
        className={cn(
          "fixed inset-y-0 right-0 z-50 flex w-80 shrink-0 flex-col border-l bg-sidebar text-sidebar-foreground transition-transform lg:static lg:translate-x-0",
          open ? "translate-x-0" : "translate-x-full",
          collapsed && "lg:hidden"
        )}
      >
        <div className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
          <span className="mr-auto font-medium text-sm">Session</span>
          {waitingForSubagents ? (
            <span
              className="flex items-center gap-1.5 text-amber-600 text-xs dark:text-amber-400"
              title="The manager is woken when every subagent of the batch has finished, or as soon as one fails"
            >
              <HourglassIcon className="size-3.5" />
              Waiting for subagents
            </span>
          ) : agent?.manager.status === "running" ? (
            <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
              <span className="relative flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-sky-400 opacity-75" />
                <span className="relative inline-flex size-2 rounded-full bg-sky-500" />
              </span>
              Live
            </span>
          ) : null}
          <Button
            aria-label="Close panel"
            className="lg:hidden"
            onClick={onClose}
            size="icon-sm"
            variant="ghost"
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        {hasDetails ? (
          <AgentDetails
            agent={agent}
            onCancelSubagent={onCancelSubagent}
            onStopAll={onStopAll}
            onCreatePullRequest={onCreatePullRequest}
            onMergePullRequest={onMergePullRequest}
            pullBusy={pullBusy}
            pullNotes={pullNotes}
            repositories={repositories}
            runs={runs}
            stopping={stopping}
            subagents={subagents}
            waitingForSubagents={waitingForSubagents}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
            <BotIcon className="size-8 text-muted-foreground" />
            <p className="font-medium text-sm">No agent activity yet</p>
            <p className="text-muted-foreground text-xs">
              Agent runs, subagents and branches for this session will show up here.
            </p>
          </div>
        )}
      </aside>
    </>
  );
}

function AgentDetails({
  agent,
  runs,
  repositories,
  subagents,
  onCancelSubagent,
  onStopAll,
  stopping,
  pullBusy,
  pullNotes,
  onCreatePullRequest,
  onMergePullRequest,
  waitingForSubagents,
}: {
  agent: AgentSession | null;
  runs: SessionRun[];
  repositories: SessionRepository[];
  subagents: Subagent[];
  pullBusy?: string | null;
  pullNotes?: Record<string, { error?: string; info?: string }>;
  onCreatePullRequest?: (repositoryId: string) => void;
  onMergePullRequest?: (repositoryId: string) => void;
  onCancelSubagent?: (id: string) => void;
  onStopAll?: () => void;
  stopping?: boolean;
  waitingForSubagents?: boolean;
}) {
  const manager = agent?.manager;
  const managerCompany = manager ? modelCompany(manager.model, manager.runtime) : null;
  const branch = agent?.branch;
  const done = subagents.filter((s) => !isActive(s)).length;
  const anyActive = subagents.some(isActive);
  const now = useNow();

  return (
    <div className="flex-1 divide-y overflow-y-auto">
      {/* Manager agent */}
      {manager && (
        <Section icon={<WorkflowIcon className="size-4" />} title="Manager agent">
          <div className="space-y-3 rounded-lg border bg-background p-3">
            <div className="flex items-start gap-2.5">
              <div
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-md",
                  managerCompany
                    ? managerCompany.tint
                    : "bg-primary text-primary-foreground"
                )}
              >
                {managerCompany ? (
                  <managerCompany.Logo className={cn("size-4", managerCompany.color)} />
                ) : (
                  <BotIcon className="size-4" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="truncate font-medium text-sm">{manager.name}</p>
                  <StatusBadge status={waitingForSubagents ? "waiting" : manager.status} />
                </div>
                <p className="truncate text-muted-foreground text-xs">
                  {manager.runtime ? `${manager.model} · ${manager.runtime}` : manager.model}
                </p>
                {manager.thinking && (
                  <p className="truncate text-muted-foreground text-xs">Thinking: {manager.thinking}</p>
                )}
              </div>
            </div>
            <p className="text-muted-foreground text-xs leading-relaxed">
              {waitingForSubagents
                ? "Waiting for subagents to finish. It is woken with their reports when the whole batch is done, or as soon as one fails."
                : manager.step}
            </p>
          </div>
        </Section>
      )}

      {runs.length > 0 && (
        <Section
          action={<UsageBreakdown now={now} runs={runs} subagents={subagents} />}
          icon={<GaugeIcon className="size-4" />}
          title="Usage"
        >
          <SessionUsage now={now} runs={runs} subagents={subagents} />
        </Section>
      )}

      {/* Subagents */}
      {subagents.length > 0 && (
        <Section
          action={
            anyActive && onStopAll ? (
              <Button
                disabled={stopping}
                onClick={onStopAll}
                size="sm"
                variant="outline"
              >
                <SquareIcon className="size-3.5" />
                Stop all
              </Button>
            ) : undefined
          }
          icon={<BotIcon className="size-4" />}
          meta={`${done}/${subagents.length}`}
          title="Subagents"
        >
          <ul className="space-y-2">
            {subagents.map((subagent) => (
              <SubagentRow
                key={subagent.id}
                now={now}
                onCancel={onCancelSubagent}
                subagent={subagent}
              />
            ))}
          </ul>
        </Section>
      )}

      {/* Repositories, their branches and the way to a pull request */}
      {repositories.length > 0 && (
        <Section
          icon={<FolderGit2Icon className="size-4" />}
          meta={repositories.length > 1 ? String(repositories.length) : undefined}
          title="Repositories"
        >
          <ul className="space-y-2">
            {repositories.map((repository) => (
              <RepositoryCard
                branch={branch}
                key={repository.id}
                onCreatePullRequest={onCreatePullRequest}
                onMergePullRequest={onMergePullRequest}
                pullBusy={pullBusy === repository.id}
                pullNote={pullNotes?.[repository.id]}
                repository={repository}
                subagents={subagents}
              />
            ))}
          </ul>
        </Section>
      )}

    </div>
  );
}

/** What the whole session used, and the manager's and the subagents' part of it. */
function SessionUsage({
  runs,
  subagents,
  now,
}: {
  runs: SessionRun[];
  subagents: Subagent[];
  now: number | null;
}) {
  const subagentRuns = subagents.flatMap((subagent) => subagent.runs);
  const total = sumUsage([...runs, ...subagentRuns], now);
  const parts = [
    { label: "Manager", usage: sumUsage(runs, now) },
    { label: "Subagents", usage: sumUsage(subagentRuns, now) },
  ];
  return (
    <div className="space-y-3">
      <SessionContext label={subagents.length > 0 ? "Manager's context" : "Context"} runs={runs} />
      <dl className="grid grid-cols-3 gap-2 text-center">
        <Stat label="Tokens" value={formatTokens(total.tokens && totalTokens(total.tokens))} />
        <Stat label="Cost" value={formatCost(total.costUsd)} />
        <Stat label="Elapsed" value={formatDuration(total.elapsedMs)} />
      </dl>
      {total.tokens && (
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs">
          {TOKEN_KINDS.map(({ kind, label, hint }) => (
            <div className="flex justify-between gap-2" key={kind} title={hint}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="tabular-nums">{formatTokens(total.tokens?.[kind])}</dd>
            </div>
          ))}
        </dl>
      )}
      {subagents.length > 0 && (
        <table className="w-full text-xs tabular-nums">
          <tbody>
            {parts.map(({ label, usage }) => (
              <tr key={label}>
                <th className="py-0.5 text-left font-normal text-muted-foreground" scope="row">
                  {label}
                </th>
                <td className="text-right">{formatTokens(usage.tokens && totalTokens(usage.tokens))}</td>
                <td className="text-right">{formatCost(usage.costUsd)}</td>
                <td className="text-right">{formatDuration(usage.elapsedMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Above it, the agent will soon have to summarize its conversation. */
const NEARLY_FULL = 80;

/** How much of its context the session's agent has filled, which its next run goes on from. */
function SessionContext({ label, runs }: { label: string; runs: SessionRun[] }) {
  const context = currentContext(runs);
  if (!context) return null;
  const percent = contextPercent(context);
  const nearlyFull = percent !== undefined && percent >= NEARLY_FULL;
  const { compactions } = sumUsage(runs, null);
  return (
    <div className="text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground tabular-nums" title={`${context.tokens.toLocaleString()} tokens`}>
          {formatTokens(context.tokens)}
          {percent !== undefined && ` / ${formatTokens(context.window)} · ${percent}%`}
        </span>
      </div>
      {percent !== undefined && (
        <Meter
          className="mt-1"
          fillClassName={nearlyFull ? "bg-amber-500 dark:bg-amber-400" : "bg-foreground/70"}
          label={label}
          percent={percent}
        />
      )}
      {nearlyFull && (
        <p className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
          <TriangleAlertIcon aria-hidden className="size-3 shrink-0 text-amber-600 dark:text-amber-400" />
          Nearly full. The agent summarizes the conversation when it runs out of room.
        </p>
      )}
      {!!compactions && (
        <p className="mt-1 text-[11px] text-muted-foreground">
          Compacted {compactions === 1 ? "once" : `${compactions} times`}: older messages were summarized to make room.
        </p>
      )}
    </div>
  );
}

function RepositoryCard({
  repository,
  branch,
  subagents,
  pullBusy,
  pullNote,
  onCreatePullRequest,
  onMergePullRequest,
}: {
  repository: SessionRepository;
  /** Runner-reported details for that branch, when they are for this one. */
  branch: AgentSession["branch"];
  /** The session's subagents: says whether the conflict fixer is still running. */
  subagents: Subagent[];
  /** This repository's pull-request request is in flight. */
  pullBusy?: boolean;
  pullNote?: { error?: string; info?: string };
  onCreatePullRequest?: (repositoryId: string) => void;
  onMergePullRequest?: (repositoryId: string) => void;
}) {
  const details = branch?.name === repository.branch ? branch : null;
  const pr = repository.pullRequest;
  const auto = repository.autoMerge;
  // The server clears the pointer when the fixer finishes, so a set one is running.
  const fixerId = pr?.conflictSubagentId ?? auto?.conflictSubagentId ?? null;
  const fixing = fixerId ? subagents.find((s) => s.id === fixerId) : undefined;
  return (
    <li className="space-y-2.5 rounded-lg border bg-background p-3 text-sm">
      <a
        className="group flex items-center gap-2 hover:underline"
        href={repository.url}
        rel="noreferrer"
        target="_blank"
        title={repository.url}
      >
        <span className="truncate font-medium">{repository.name}</span>
        {repository.readOnly && <Badge className="shrink-0">Read-only</Badge>}
        <ExternalLinkIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </a>

      <div className="flex items-center gap-2">
        <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" />
        {repository.branchUrl ? (
          <a
            className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs hover:underline"
            href={repository.branchUrl}
            rel="noreferrer"
            target="_blank"
            title={`Branch ${repository.branch} on the host`}
          >
            {repository.branch}
          </a>
        ) : (
          <code className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
            {repository.branch}
          </code>
        )}
        {details && (
          <span className="ml-auto shrink-0 text-muted-foreground text-xs tabular-nums">
            ↑{details.ahead} ↓{details.behind}
          </span>
        )}
      </div>
      <p className="pl-6 text-muted-foreground text-xs">
        from <code className="font-mono">{repository.baseBranch}</code>
      </p>
      {repository.readOnly && (
        <p className="pl-6 text-muted-foreground text-xs">
          Read-only in this workspace: agents clone it, but can&apos;t push or open pull requests for it.
        </p>
      )}

      {details && (
        <div className="flex items-start gap-2">
          <GitCommitHorizontalIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <p className="truncate text-xs">{details.lastCommit.message}</p>
            <p className="text-muted-foreground text-xs">
              <code className="font-mono">{details.lastCommit.sha}</code> ·{" "}
              {details.lastCommit.when}
            </p>
          </div>
        </div>
      )}

      {pr ? (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <GitPullRequestIcon className="size-4 shrink-0 text-muted-foreground" />
            <a
              className="min-w-0 truncate text-xs hover:underline"
              href={pr.url}
              rel="noreferrer"
              target="_blank"
              title={pr.title}
            >
              <span className="font-medium">#{pr.number}</span>{" "}
              {pr.title || "Pull request"}
            </a>
            <Badge
              className={cn(
                "ml-auto shrink-0 capitalize",
                pullRequestStateClass[pr.state]
              )}
            >
              {pr.state}
            </Badge>
          </div>

          {pr.state === "open" && onMergePullRequest && !repository.readOnly && (
            <Button
              className="w-full"
              disabled={pullBusy}
              onClick={() => onMergePullRequest(repository.id)}
              size="sm"
              title={`Merge #${pr.number} through the GitHub API`}
            >
              {pullBusy ? (
                <LoaderCircleIcon className="animate-spin" />
              ) : (
                <GitMergeIcon />
              )}
              Merge
            </Button>
          )}

          {pr.conflictSubagentId && (
            <p className="flex items-start gap-1.5 text-muted-foreground text-xs">
              <LoaderCircleIcon className="mt-0.5 size-3.5 shrink-0 animate-spin" />
              <span>
                {fixing ? (
                  <Link
                    className="underline-offset-4 hover:underline"
                    href={sessionHref(fixing.sessionId)}
                  >
                    A subagent is fixing the conflicts
                  </Link>
                ) : (
                  "A subagent is fixing the conflicts"
                )}
                : it merges {repository.baseBranch} into {repository.branch}. Merge
                again when it finishes.
              </span>
            </p>
          )}
        </div>
      ) : onCreatePullRequest && !repository.readOnly ? (
        <Button
          className="w-full"
          disabled={pullBusy || !repository.pushedSha}
          onClick={() => onCreatePullRequest(repository.id)}
          size="sm"
          title={
            repository.pushedSha
              ? `Open a pull request: ${repository.branch} → ${repository.baseBranch}`
              : "The branch has no commits on the host yet: the agent pushes as it works"
          }
          variant="outline"
        >
          {pullBusy ? (
            <LoaderCircleIcon className="animate-spin" />
          ) : (
            <GitPullRequestIcon />
          )}
          Create pull request
        </Button>
      ) : null}

      {repository.ci && (
        // A blocked merge says why itself.
        <CiStatus ci={auto?.state === "blocked" ? { ...repository.ci, error: null } : repository.ci} />
      )}

      {auto && (
        <div className="space-y-1 border-t pt-2">
          <p
            className={cn(
              "flex items-start gap-2 text-xs",
              auto.state === "blocked" && "text-destructive"
            )}
          >
            {auto.state === "merged" ? (
              <GitMergeIcon className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            ) : auto.state === "blocked" ? (
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
            ) : (
              <LoaderCircleIcon className="mt-0.5 size-3.5 shrink-0 animate-spin" />
            )}
            <span className="min-w-0">
              {auto.state === "merged" ? (
                <>
                  Auto-merged into <code className="font-mono">{auto.into}</code>
                  {auto.sha && (
                    <>
                      {" as "}
                      <code className="font-mono">{auto.sha.slice(0, 7)}</code>
                    </>
                  )}
                  .
                </>
              ) : auto.state === "blocked" ? (
                <>
                  Auto-merge didn&apos;t finish: {auto.error ?? "GitHub refused the merge."}
                </>
              ) : auto.state === "conflict" ? (
                <>
                  {fixing ? (
                    <Link
                      className="underline-offset-4 hover:underline"
                      href={sessionHref(fixing.sessionId)}
                    >
                      A subagent is fixing the conflicts
                    </Link>
                  ) : (
                    "A subagent is fixing the conflicts"
                  )}
                  : the merge retries when it finishes.
                </>
              ) : auto.state === "pending" && repository.ci?.state === "waiting" ? (
                <>
                  Merges into <code className="font-mono">{auto.into}</code> when GitHub Actions
                  passes.
                </>
              ) : (
                <>
                  {auto.state === "pending" ? "Queued to merge" : "Merging"} into{" "}
                  <code className="font-mono">{auto.into}</code>…
                </>
              )}
            </span>
          </p>
          {auto.claim && (
            <p className="flex items-start gap-2 text-muted-foreground text-xs">
              <GitMergeIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0">
                {auto.claim.sessionId ? (
                  <Link
                    className="underline-offset-4 hover:underline"
                    href={sessionHref(auto.claim.sessionId)}
                  >
                    {auto.claim.agent}
                  </Link>
                ) : (
                  auto.claim.agent
                )}{" "}
                is merging it{auto.claim.note ? `: ${auto.claim.note}` : "."}
              </span>
            </p>
          )}
        </div>
      )}

      {pullNote?.error && (
        <p className="text-destructive text-xs">{pullNote.error}</p>
      )}
      {pullNote?.info && (
        <p className="text-muted-foreground text-xs">{pullNote.info}</p>
      )}
    </li>
  );
}

/** GitHub Actions on the session's last pushed commit, one line per workflow. */
function CiStatus({ ci }: { ci: SessionCi }) {
  // Passed without a run: no workflow is for this branch.
  if (ci.state !== "waiting" && !ci.runs.length && !ci.error) return null;
  return (
    <div className="space-y-1 border-t pt-2 text-xs">
      <p className="text-muted-foreground">
        GitHub Actions on <code className="font-mono">{ci.sha.slice(0, 7)}</code>
      </p>
      {ci.runs.map((run) => (
        <p className="flex items-center gap-2" key={run.url}>
          <CiRunIcon status={run.status} />
          <a
            className="min-w-0 truncate underline-offset-4 hover:underline"
            href={run.url}
            rel="noreferrer"
            target="_blank"
          >
            {run.name}
          </a>
          <span
            className={cn(
              "ml-auto shrink-0",
              run.status === "failed" ? "text-destructive" : "text-muted-foreground"
            )}
          >
            {run.status}
          </span>
        </p>
      ))}
      {!ci.runs.length && !ci.error && (
        <p className="flex items-center gap-2 text-muted-foreground">
          <CiRunIcon status="running" />
          Waiting for the workflows to start
        </p>
      )}
      {ci.error && <p className="text-destructive">{ci.error}</p>}
    </div>
  );
}

function CiRunIcon({ status }: { status: CiRun["status"] }) {
  switch (status) {
    case "passed":
      return <CircleCheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
    case "failed":
      return <CircleXIcon className="size-3.5 shrink-0 text-destructive" />;
    default:
      return <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />;
  }
}

function SubagentRow({
  subagent,
  now,
  onCancel,
}: {
  subagent: Subagent;
  now: number | null;
  onCancel?: (id: string) => void;
}) {
  const meta = subagentMeta[subagent.status];
  const active = isActive(subagent);
  const usage = sumUsage(subagent.runs, now);
  const context = currentContext(subagent.runs);
  const percent = context && contextPercent(context);
  return (
    <li className="rounded-lg border bg-background p-2.5">
      <div className="flex items-center gap-2">
        {meta.icon}
        <Link
          className="truncate font-medium text-sm underline-offset-4 hover:underline"
          href={sessionHref(subagent.sessionId)}
        >
          {subagent.title}
        </Link>
        {active && onCancel && (
          <Button
            aria-label={`Cancel ${subagent.title}`}
            className="ml-auto shrink-0 text-muted-foreground"
            onClick={() => onCancel(subagent.id)}
            size="icon-xs"
            title="Cancel subagent"
            variant="ghost"
          >
            <XIcon className="size-3.5" />
          </Button>
        )}
        <span
          className={cn(
            "shrink-0 text-muted-foreground text-xs tabular-nums",
            !active && "ml-auto"
          )}
        >
          {formatDuration(usage.elapsedMs)}
        </span>
      </div>
      <p className="mt-1 flex items-center gap-1.5 pl-6 text-muted-foreground text-xs">
        <ModelLogo
          className="size-3"
          fallback={<BotIcon className="size-3" />}
          model={subagent.model}
          runtime={subagent.runtime}
        />
        {subagent.agentName}
        {subagent.task && (
          <>
            <span>·</span>
            <Link
              className="rounded bg-muted px-1 font-mono text-[10px] hover:text-foreground"
              href={taskHref(subagent.task.id)}
            >
              #{subagent.task.number}
            </Link>
          </>
        )}
        {subagent.worker && (
          <>
            <span>·</span>
            <span className="flex min-w-0 items-center gap-1" title="The worker its manager chose for it">
              <ServerIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{workerName(subagent.worker)}</span>
            </span>
          </>
        )}
        {context && (
          <span
            className="ml-auto shrink-0 text-[11px] tabular-nums"
            title={`Context: ${context.tokens.toLocaleString()} tokens${
              context.window ? ` of ${context.window.toLocaleString()}` : ""
            }`}
          >
            Context {percent === undefined ? formatTokens(context.tokens) : `${percent}%`}
          </span>
        )}
      </p>
      <p className="mt-1 line-clamp-2 pl-6 text-muted-foreground text-xs">
        {subagent.error ? (
          <span className="text-destructive">{subagent.error}</span>
        ) : (
          subagent.step
        )}
      </p>
      <div className="mt-2 flex items-center gap-2 pl-6">
        <span className={cn("rounded px-1.5 py-0.5 font-medium text-[10px]", meta.badge)}>
          {meta.label}
        </span>
        {subagent.attempts > 1 && (
          <span
            className="shrink-0 text-[10px] text-muted-foreground"
            title="Its manager ran it again after it failed"
          >
            Attempt {subagent.attempts}
          </span>
        )}
        {subagent.model && (
          <span className="truncate text-[11px] text-muted-foreground">
            {subagent.model}
            {subagent.runtime && ` · ${subagent.runtime}`}
          </span>
        )}
        {usage.tokens !== undefined && (
          <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {formatTokens(totalTokens(usage.tokens))} · {formatCost(usage.costUsd)}
          </span>
        )}
      </div>
    </li>
  );
}

function Section({
  title,
  icon,
  meta,
  action,
  children,
}: {
  title: string;
  icon: ReactNode;
  meta?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Collapsible defaultOpen>
      <div className="flex items-center gap-2 px-4 py-3">
        <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-2 text-left font-medium text-muted-foreground text-xs uppercase tracking-wide hover:text-foreground">
          {icon}
          {title}
          {meta && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono normal-case tracking-normal">
              {meta}
            </span>
          )}
          <ChevronDownIcon className="ml-auto size-4 transition-transform group-data-[panel-open]:rotate-180" />
        </CollapsibleTrigger>
        {action}
      </div>
      <CollapsibleContent className="px-4 pb-4">{children}</CollapsibleContent>
    </Collapsible>
  );
}

function StatusBadge({ status }: { status: ManagerStatus }) {
  const meta = statusMeta[status];
  return <Badge className={meta.badge}>{meta.label}</Badge>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-muted/60 px-2 py-1.5">
      <dt className="text-[10px] text-muted-foreground uppercase tracking-wide">
        {label}
      </dt>
      <dd className="font-medium text-sm tabular-nums">{value}</dd>
    </div>
  );
}

