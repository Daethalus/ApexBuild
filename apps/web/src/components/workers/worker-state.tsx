import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { useAppMode } from "@/lib/app-mode";
import { cn } from "@/lib/utils";
import { formatAgo, runs, STATE_LABEL, type WorkerState, workerState } from "@/lib/workers/state";
import type { WorkerInfo } from "@apex/protocol/workers";

const STATE_CLASS: Record<WorkerState, string> = {
  online: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  offline: "bg-muted text-muted-foreground",
  preparing: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  problem: "bg-destructive/10 text-destructive",
  off: "bg-muted text-muted-foreground",
};

const STATE_ICON: Record<WorkerState, ReactNode> = {
  online: <CircleCheckIcon />,
  offline: <CircleDashedIcon />,
  preparing: <LoaderCircleIcon className="animate-spin" />,
  problem: <TriangleAlertIcon />,
  off: <CircleSlashIcon />,
};

export const StateBadge = ({ state }: { state: WorkerState }) => (
  <span
    className={cn(
      "inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 font-medium text-[10px] [&>svg]:size-3",
      STATE_CLASS[state]
    )}
  >
    {STATE_ICON[state]}
    {STATE_LABEL[state]}
  </span>
);

/** What the worker is doing, and how far it is with the settings. */
export function WorkerProgress({ worker, now }: { worker: WorkerInfo; now: number }) {
  const local = useAppMode() === "local";
  const it = local ? "This computer" : "The worker";
  const state = workerState(worker);
  const message = worker.status?.message;
  // Until its next heartbeat's answer it goes on with the settings before.
  const sending = !!worker.status && worker.status.revision < worker.revision;
  let text: ReactNode;
  if (state === "offline") {
    text = worker.lastSeenAt
      ? `${it} is offline. It gets the settings as soon as it is back.`
      : `${it} hasn't connected yet. You can set it up now: it gets the settings when it connects.`;
  } else if (sending) {
    text = `${it} is getting the new settings. Runs in progress aren't cut off.`;
  } else if (state === "off") {
    text = `${it} takes no new runs. Those in progress finish.`;
  } else if (state === "preparing") {
    text = (
      <>
        {message ?? "It is applying the settings."}{" "}
        <span className="text-muted-foreground">
          It takes new runs when it is done. Runs in progress aren&apos;t cut off.
        </span>
      </>
    );
  } else if (state === "problem") {
    text = (
      <>
        <span className="text-destructive">{message ?? "It can't run agents with these settings."}</span>{" "}
        <span className="text-muted-foreground">It takes no new runs until this is solved.</span>
      </>
    );
  } else {
    text = `${it} takes runs with these settings. Changes count from the next run on.`;
  }

  return (
    <div
      className={cn(
        "space-y-2 rounded-lg border p-3 text-sm",
        state === "problem" && !sending ? "border-destructive/30 bg-destructive/5" : "bg-muted/40"
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs tabular-nums">
        <StateBadge state={sending && state !== "off" ? "preparing" : state} />
        {worker.online && <span>{worker.active ? `${runs(worker.active)} in progress` : "No runs now"}</span>}
        {!worker.online && worker.lastSeenAt && (
          <span title={new Date(worker.lastSeenAt).toLocaleString()}>
            seen {formatAgo(Date.parse(worker.lastSeenAt), now)}
          </span>
        )}
      </div>
      {/* Room for two lines on a narrow screen, so the form doesn't move while a save is applied. */}
      <p aria-live="polite" className="min-h-10 break-words @2xl:min-h-0">
        {text}
      </p>
    </div>
  );
}
