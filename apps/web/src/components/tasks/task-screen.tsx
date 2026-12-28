import { useEffect, useState } from "react";

import { PageHeader } from "@/components/page-header";
import { Spinner } from "@/components/ui/spinner";
import { tasksApi } from "@/lib/tasks/client";
import { WorkspaceScope } from "@/lib/workspaces/use-workspace";
import type { AccountTaskDetailResponse } from "@apex/protocol/tasks";

import { TaskDetail } from "./task-detail";
import { type TaskFailure, taskFailure, TaskUnavailable } from "./task-unavailable";

/**
 * A task's page. Its URL names no workspace, so the task is read first, and
 * says which workspace the page's agents, members and labels come from.
 */
export function TaskScreen({ taskId }: { taskId: string }) {
  const [detail, setDetail] = useState<AccountTaskDetailResponse | null>(null);
  const [failure, setFailure] = useState<TaskFailure | null>(null);
  /** Bumped by "Try again". */
  const [attempt, setAttempt] = useState(0);

  // `TaskDetail` reads the task again whenever the page is shown.
  useEffect(() => {
    if (detail) return;
    let cancelled = false;
    tasksApi.get(taskId).then(
      (loaded) => {
        if (!cancelled) setDetail(loaded);
      },
      (error) => {
        if (!cancelled) setFailure(taskFailure(error));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [attempt, detail, taskId]);

  if (detail) {
    return (
      <WorkspaceScope workspace={detail.workspace.slug}>
        <TaskDetail initial={detail} />
      </WorkspaceScope>
    );
  }
  if (failure) {
    const retry = () => {
      setFailure(null);
      setAttempt((n) => n + 1);
    };
    return <TaskUnavailable failure={failure} onRetry={retry} />;
  }
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="Task" />
      <div className="flex flex-1 items-center justify-center gap-2 text-muted-foreground text-sm">
        <Spinner />
        Loading task…
      </div>
    </main>
  );
}
