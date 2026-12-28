import { PageHeader } from "@/components/page-header";
import { Button, buttonVariants } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import Link from "@/lib/link";
import { tasksHref } from "@/lib/workspaces/links";

/** Why a task can't be shown: there is none (to this user), or it didn't load. */
export type TaskFailure = "not-found" | "error";

export const taskFailure = (error: unknown): TaskFailure =>
  error instanceof ApiError && error.status === 404 ? "not-found" : "error";

/** What a task's page shows instead of a task it can't show. */
export function TaskUnavailable({ failure, onRetry }: { failure: TaskFailure; onRetry: () => void }) {
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="Task" />
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="font-medium">
          {failure === "not-found" ? "Task not found" : "Couldn't load this task"}
        </p>
        <p className="max-w-sm text-muted-foreground text-sm">
          {failure === "not-found"
            ? "It may have been deleted, or you can no longer open its workspace."
            : "Check that the API is reachable and try again."}
        </p>
        {failure === "error" && (
          <Button onClick={onRetry} variant="outline">
            Try again
          </Button>
        )}
        {/* Not its workspace's board: the user may not be able to open that either. */}
        <Link className={buttonVariants({ variant: "outline" })} href={tasksHref}>
          Back to tasks
        </Link>
      </div>
    </main>
  );
}
