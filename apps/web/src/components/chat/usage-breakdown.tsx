import { BotIcon, ListIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import Link from "@/lib/link";
import {
  contextPercent,
  formatCost,
  formatTokens,
  sumUsage,
  TOKEN_KINDS,
  type Usage,
} from "@/lib/sessions/usage";
import { cn } from "@/lib/utils";
import { sessionHref } from "@/lib/workspaces/links";
import {
  type RunStatus,
  type RunTrigger,
  type SessionRun,
  type Subagent,
  totalTokens,
} from "@apex/protocol/sessions";

import { ModelLogo } from "../agents/model-icon";
import { fullDate } from "../tasks/task-meta";
import { formatDuration } from "./elapsed";

/** What started a run of the session itself. */
const TRIGGER_LABEL: Record<RunTrigger, string> = {
  user: "Message",
  wake: "Subagent reports",
  subagent: "Assignment",
  workflow: "Workflow",
};

const STATUS: Record<RunStatus, { label: string; className?: string }> = {
  queued: { label: "Queued" },
  running: { label: "Running", className: "text-sky-600 dark:text-sky-400" },
  completed: { label: "Done", className: "text-emerald-600 dark:text-emerald-400" },
  cancelled: { label: "Stopped" },
  failed: { label: "Failed", className: "text-destructive" },
};

/** Opens a table of every run of the session and its subagents, with what each used. */
export function UsageBreakdown({
  runs,
  subagents,
  now,
}: {
  runs: SessionRun[];
  subagents: Subagent[];
  /** The ticking clock (`useNow`). */
  now: number | null;
}) {
  const subagentRuns = subagents.flatMap((subagent) => subagent.runs);
  const all = [...runs, ...subagentRuns];
  // Some providers have no known prices, so their runs' cost never comes.
  const unpriced = all.filter((run) => run.finishedAt && run.tokens && run.costUsd === undefined).length;
  return (
    <Dialog>
      <DialogTrigger render={<Button size="sm" variant="outline" />}>
        <ListIcon className="size-3.5" />
        Breakdown
      </DialogTrigger>
      <DialogContent className="sm:max-w-6xl">
        <DialogHeader>
          <DialogTitle>Usage breakdown</DialogTitle>
          <DialogDescription>
            What every run used. Context is how much the model held at the end of the run. Every request
            sends it again, mostly from the model&apos;s cache, so the tokens add up to far more. Elapsed is
            time spent working, added up: subagents work at the same time, so it can be longer than you
            waited.
          </DialogDescription>
        </DialogHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Run</TableHead>
              <TableHead>Model</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Context</TableHead>
              {TOKEN_KINDS.map(({ kind, label, hint }) => (
                <TableHead className="text-right" key={kind} title={hint}>
                  {label}
                </TableHead>
              ))}
              <TableHead className="text-right">Total</TableHead>
              <TableHead className="text-right">Cost</TableHead>
              <TableHead className="text-right">Elapsed</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {subagents.length > 0 && (
              <GroupRow label={`Manager (${runs.length})`} usage={sumUsage(runs, now)} />
            )}
            {runs.map((run, i) => (
              <RunRow
                key={run.id}
                name={
                  <>
                    <span className="mr-1.5 text-muted-foreground">{i + 1}</span>
                    {TRIGGER_LABEL[run.trigger]}
                  </>
                }
                now={now}
                run={run}
              />
            ))}
            {subagents.length > 0 && (
              <GroupRow label={`Subagents (${subagents.length})`} usage={sumUsage(subagentRuns, now)} />
            )}
            {subagents.map((subagent) =>
              subagent.runs.map((run, i) => (
                <RunRow
                  key={run.id}
                  name={
                    <>
                      <Link
                        className="underline-offset-4 hover:underline"
                        href={sessionHref(subagent.sessionId)}
                      >
                        {subagent.title}
                      </Link>
                      {subagent.runs.length > 1 && (
                        <span className="ml-1.5 text-muted-foreground">attempt {i + 1}</span>
                      )}
                    </>
                  }
                  now={now}
                  run={run}
                />
              ))
            )}
          </TableBody>
          <TableFooter>
            <TableRow>
              {/* Contexts don't add up: each is what one run held at its end. */}
              <TableCell colSpan={4}>Total</TableCell>
              <UsageCells usage={sumUsage(all, now)} />
            </TableRow>
          </TableFooter>
        </Table>
        {unpriced > 0 && (
          <p className="text-muted-foreground text-xs">
            {unpriced === 1 ? "The cost of 1 run isn't" : `The costs of ${unpriced} runs aren't`} known, so
            the total leaves {unpriced === 1 ? "it" : "them"} out.
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

function GroupRow({ label, usage }: { label: string; usage: Usage }) {
  return (
    <TableRow className="bg-muted/30 font-medium">
      <TableCell className="py-2" colSpan={4}>
        {label}
      </TableCell>
      <UsageCells className="py-2" usage={usage} />
    </TableRow>
  );
}

function RunRow({ name, run, now }: { name: ReactNode; run: SessionRun; now: number | null }) {
  const status = STATUS[run.status];
  return (
    <TableRow>
      <TableCell className="py-2">
        <div className="max-w-64 truncate">{name}</div>
        <time className="text-muted-foreground text-xs" dateTime={run.startedAt ?? run.createdAt}>
          {fullDate(run.startedAt ?? run.createdAt)}
        </time>
      </TableCell>
      <TableCell className="py-2 text-xs">
        <div className="flex items-center gap-1.5" title={run.agentName}>
          <ModelLogo
            className="size-3"
            fallback={<BotIcon className="size-3" />}
            model={run.model}
            runtime={run.runtime}
          />
          {run.model ?? "—"}
        </div>
      </TableCell>
      <TableCell className={cn("py-2 text-muted-foreground text-xs", status.className)}>
        {status.label}
      </TableCell>
      <TableCell className="py-2 text-right tabular-nums">
        <RunContext run={run} />
      </TableCell>
      <UsageCells className="py-2" usage={sumUsage([run], now)} />
    </TableRow>
  );
}

function RunContext({ run: { context, compactions } }: { run: SessionRun }) {
  const percent = context && contextPercent(context);
  const details = [
    percent !== undefined && `${percent}% of ${formatTokens(context?.window)}`,
    !!compactions && `compacted ${compactions}×`,
  ].filter(Boolean);
  return (
    <>
      <div title={context?.tokens.toLocaleString()}>{formatTokens(context?.tokens)}</div>
      {details.length > 0 && <div className="text-muted-foreground text-xs">{details.join(" · ")}</div>}
    </>
  );
}

function UsageCells({ usage, className }: { usage: Usage; className?: string }) {
  const cell = cn("text-right tabular-nums", className);
  const counts = [
    ...TOKEN_KINDS.map(({ kind }) => ({ key: kind, tokens: usage.tokens?.[kind] })),
    { key: "total", tokens: usage.tokens && totalTokens(usage.tokens) },
  ];
  return (
    <>
      {counts.map(({ key, tokens }) => (
        <TableCell className={cell} key={key} title={tokens?.toLocaleString()}>
          {formatTokens(tokens)}
        </TableCell>
      ))}
      <TableCell className={cell}>{formatCost(usage.costUsd)}</TableCell>
      <TableCell className={cell}>{formatDuration(usage.elapsedMs)}</TableCell>
    </>
  );
}
