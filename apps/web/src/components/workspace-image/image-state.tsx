import { CircleCheckIcon, CircleDashedIcon, CircleXIcon, LoaderCircleIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import type { ImageState } from "@apex/protocol/workspace-image";

/** Still being made, so the page asks often. */
export const isGoing = (state: ImageState) => state === "queued" || state === "preparing";

const STATE_CLASS: Record<ImageState, string> = {
  ready: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  preparing: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  failed: "bg-destructive/10 text-destructive",
  queued: "bg-muted text-muted-foreground",
};

const STATE_ICON: Record<ImageState, ReactNode> = {
  ready: <CircleCheckIcon />,
  preparing: <LoaderCircleIcon className="animate-spin" />,
  failed: <CircleXIcon />,
  queued: <CircleDashedIcon />,
};

export function ImageStateBadge({ state, pulls }: { state: ImageState; pulls: boolean }) {
  const label = { queued: "Queued", preparing: pulls ? "Pulling" : "Building", ready: "Ready", failed: "Failed" };
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 font-medium text-[11px] [&>svg]:size-3",
        STATE_CLASS[state]
      )}
    >
      {STATE_ICON[state]}
      {label[state]}
    </span>
  );
}
