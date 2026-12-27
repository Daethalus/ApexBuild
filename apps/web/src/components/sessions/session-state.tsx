import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  HourglassIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import type { SessionSummary } from "@apex/protocol/sessions";

/**
 * How a session shows up in the sidebar and on the all-sessions screen: the
 * icon next to its title says what the session is doing — running, waiting for
 * its subagents, or how its last run ended. The last result stays visible after
 * the session is opened (a new run replaces it); the same visual language as
 * the run status icons in the chat itself.
 */
export function sessionState(session: SessionSummary): { icon: ReactNode; label: string } {
  const run = session.activeRun;
  if (run) {
    return run.status === "running"
      ? {
          icon: <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-sky-500" />,
          label: "Run in progress",
        }
      : {
          icon: <CircleDashedIcon className="size-4 shrink-0 text-muted-foreground" />,
          label: "Run queued",
        };
  }
  // The manager ended its turn but its subagent batch will wake it: a check
  // would say the work is done while the subagents (and their merges) aren't.
  if (session.waitingForSubagents) {
    // The row's sr-only label already announces the state, so the wrapper is
    // hidden from screen readers and only gives the hover tooltip.
    return {
      icon: (
        <span aria-hidden="true" className="shrink-0" title="Waiting for subagents">
          <HourglassIcon className="size-4 text-amber-500" />
        </span>
      ),
      label: "Waiting for subagents",
    };
  }
  const lastRun = session.lastRun;
  if (lastRun) {
    switch (lastRun.status) {
      case "failed":
        return {
          icon: <CircleXIcon className="size-4 shrink-0 text-destructive" />,
          label: "Last run failed",
        };
      case "cancelled":
        return {
          icon: <CircleSlashIcon className="size-4 shrink-0 text-muted-foreground" />,
          label: "Last run cancelled",
        };
      default:
        return {
          icon: <CircleCheckIcon className="size-4 shrink-0 text-emerald-500" />,
          label: "Last run finished",
        };
    }
  }
  return {
    icon: <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />,
    label: "",
  };
}
