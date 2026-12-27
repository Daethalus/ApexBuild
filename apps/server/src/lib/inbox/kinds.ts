import {
  AtSignIcon,
  CircleCheckIcon,
  CircleXIcon,
  GitPullRequestIcon,
  ShieldAlertIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react";

import type { InboxKind } from "./types.ts";

export const kindMeta: Record<
  InboxKind,
  { label: string; description: string; icon: LucideIcon; tone: string }
> = {
  approval: {
    label: "Approval",
    description: "An approval is requested.",
    icon: ShieldAlertIcon,
    tone: "text-amber-500 bg-amber-500/10",
  },
  review: {
    label: "Review",
    description: "An agent moves a task into review.",
    icon: GitPullRequestIcon,
    tone: "text-violet-500 bg-violet-500/10",
  },
  failure: {
    label: "Failure",
    description: "A run fails, or the watchdog escalates an issue.",
    icon: CircleXIcon,
    tone: "text-destructive bg-destructive/10",
  },
  mention: {
    label: "Mention",
    description: "Someone @-mentions you in a task comment.",
    icon: AtSignIcon,
    tone: "text-sky-500 bg-sky-500/10",
  },
  done: {
    label: "Completed",
    description: "An agent completes a task.",
    icon: CircleCheckIcon,
    tone: "text-emerald-500 bg-emerald-500/10",
  },
  workflow: {
    label: "Workflow",
    description: "A workflow's notification output runs.",
    icon: WorkflowIcon,
    tone: "text-violet-500 bg-violet-500/10",
  },
};
