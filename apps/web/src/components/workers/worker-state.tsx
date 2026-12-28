import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import { STATE_LABEL, type WorkerState } from "@/lib/workers/state";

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
