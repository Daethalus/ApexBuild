import Link from "@/lib/link";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { tasksApi } from "@/lib/tasks/client";
import { useAdoptFieldText } from "@/lib/use-adopt-field-text";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import {
  isTaskStatus,
  TASK_LIMITS,
  type TaskPriority,
  type TaskStatus,
} from "@apex/protocol/tasks";

import { PageHeader } from "../page-header";
import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaceMembers } from "../workspaces/use-workspace-members";
import { useTaskLabels } from "./hooks";
import { LabelPicker, ManageLabelsDialog } from "./task-labels";
import { AssigneePicker, PriorityPicker, StatusPicker } from "./task-pickers";
import { messageOf } from "./task-meta";

type Draft = {
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeId: string | null;
  labelIds: string[];
};

/** Create a task. `?status=` picks the starting status (default: backlog). */
export function NewTaskScreen() {
  const workspace = useWorkspaceSlug();
  const router = useRouter();
  const statusParam = useSearchParams().get("status");
  const { members } = useWorkspaceMembers();
  const { user } = useCurrentUser();
  const labels = useTaskLabels();
  const [managingLabels, setManagingLabels] = useState(false);
  /** The form; `null` until edited, so the defaults follow `?status=`. */
  const [edited, setEdited] = useState<Draft | null>(null);
  const draft: Draft = edited ?? {
    title: "",
    description: "",
    status: isTaskStatus(statusParam) ? statusParam : "backlog",
    priority: "none",
    assigneeId: null,
    labelIds: [],
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);

  // The router (`@/router/keep-alive`) hides pages instead of unmounting them, so
  // the form would keep the last draft when visited again. Reset it on hide.
  useLayoutEffect(
    () => () => {
      setEdited(null);
      setSaving(false);
      setError(null);
      setManagingLabels(false);
    },
    []
  );

  const update = (patch: Partial<Draft>) => setEdited({ ...draft, ...patch });

  // Text typed before the page hydrated (the title is focused at once) or put
  // back by the browser isn't in the draft yet: without this, "Create task"
  // stays disabled under a title that is there.
  useAdoptFieldText({ title: titleRef, description: descriptionRef }, draft, update);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving) return;
    const title = draft.title.replace(/\s+/g, " ").trim();
    if (!title) {
      setError("Give the task a title.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      // Assigning only records the assignee: they start a manager from the task page.
      const { task } = await tasksApi.create(workspace, { ...draft, title });
      // Replace, so going back from the new task returns to the board.
      router.replace(workspaceHref(workspace, `/tasks/${task.id}`));
    } catch (err) {
      setError(messageOf(err, "Could not create the task."));
      setSaving(false);
    }
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader
        title={
          <>
            <Link
              className="text-muted-foreground hover:text-foreground"
              href={workspaceHref(workspace, "/tasks")}
            >
              Tasks
            </Link>
            <span className="mx-1.5 text-muted-foreground">/</span>
            New task
          </>
        }
      >
        <Link
          className={buttonVariants({ size: "sm", variant: "ghost" })}
          href={workspaceHref(workspace, "/tasks")}
        >
          Cancel
        </Link>
        <Button disabled={saving || !draft.title.trim()} form="new-task" size="sm" type="submit">
          {saving && <Spinner className="size-3.5" />}
          Create task
        </Button>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <form
          className="mx-auto w-full max-w-3xl px-5 pt-8 pb-16 sm:px-10"
          id="new-task"
          noValidate
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void submit();
            }
          }}
          onSubmit={submit}
        >
          <Textarea
            aria-label="Title"
            autoFocus
            className="min-h-0 resize-none overflow-hidden border-0 bg-transparent px-0 py-0 font-semibold text-2xl leading-tight tracking-tight shadow-none placeholder:text-muted-foreground/60 focus-visible:ring-0 md:text-2xl dark:bg-transparent"
            maxLength={TASK_LIMITS.title}
            onChange={(e) => update({ title: e.currentTarget.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                descriptionRef.current?.focus();
              }
            }}
            placeholder="Task title"
            ref={titleRef}
            rows={1}
            value={draft.title}
          />

          <div className="mt-4 flex flex-wrap gap-1.5">
            <StatusPicker onChange={(status) => update({ status })} value={draft.status} />
            <PriorityPicker onChange={(priority) => update({ priority })} value={draft.priority} />
            <AssigneePicker
              currentUserId={user.id}
              members={members}
              onChange={(assigneeId) => update({ assigneeId })}
              value={draft.assigneeId}
            />
            <LabelPicker
              labels={labels}
              onManage={() => setManagingLabels(true)}
              onToggle={(labelId, on) =>
                update({
                  labelIds: on
                    ? [...draft.labelIds.filter((id) => id !== labelId), labelId]
                    : draft.labelIds.filter((id) => id !== labelId),
                })
              }
              value={draft.labelIds}
            />
          </div>

          <div className="mt-6 rounded-lg border bg-card/60 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30">
            <Textarea
              aria-label="Description"
              className="max-h-[60vh] min-h-56 resize-none border-0 bg-transparent px-3 py-2.5 text-sm leading-relaxed shadow-none focus-visible:ring-0 dark:bg-transparent"
              maxLength={TASK_LIMITS.description}
              onChange={(e) => update({ description: e.currentTarget.value })}
              placeholder="Add context, links or acceptance criteria. Markdown is supported."
              ref={descriptionRef}
              value={draft.description}
            />
          </div>

          {error && (
            <p className="mt-3 text-destructive text-sm" role="alert">
              {error}
            </p>
          )}
          <p className="mt-3 text-muted-foreground text-xs">
            <kbd className="font-mono">Ctrl/⌘ Enter</kbd> to create
          </p>
        </form>
      </div>

      <ManageLabelsDialog
        labels={labels}
        onDeleted={(labelId) =>
          setEdited(
            (current) =>
              current && { ...current, labelIds: current.labelIds.filter((id) => id !== labelId) }
          )
        }
        onOpenChange={setManagingLabels}
        open={managingLabels}
      />
    </main>
  );
}
