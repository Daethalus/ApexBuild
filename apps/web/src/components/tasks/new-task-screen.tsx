import Link from "@/lib/link";
import { usePageLocation, useRouter, useSearchParams } from "@/lib/navigation";
import { type FormEvent, useRef, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { tasksApi } from "@/lib/tasks/client";
import { type OpenedFrom, openedFromHref, useOpenedFrom } from "@/lib/tasks/opened-from";
import { useAdoptFieldText } from "@/lib/use-adopt-field-text";
import { taskHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug, WorkspaceScope } from "@/lib/workspaces/use-workspace";
import { useWorkspaceChoice } from "@/lib/workspaces/workspace-choice";
import { useShown } from "@/router/keep-alive";
import {
  isTaskStatus,
  TASK_LIMITS,
  type TaskPriority,
  type TaskStatus,
} from "@apex/protocol/tasks";

import { PageHeader } from "../page-header";
import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaceMembers } from "../workspaces/use-workspace-members";
import { WorkspaceSelect } from "../workspaces/workspace-select";
import { useWorkspaces } from "../workspaces/workspaces-provider";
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
  /** Labels are one workspace's: those picked for another don't count. */
  labels: { workspace: string; ids: string[] };
};

/**
 * Create a task, in the workspace of the form's select. `?status=` picks the
 * starting status (default: backlog). Opened from a workspace's board it
 * starts with that workspace, else with the last one chosen and the user as
 * the assignee.
 */
export function NewTaskScreen() {
  // Each time it is opened it starts anew; going back to it finds the draft.
  const { key } = usePageLocation();
  const from = useOpenedFrom() ?? { board: null };
  return <NewTask from={from} key={key} />;
}

function NewTask({ from }: { from: OpenedFrom }) {
  const { workspaces } = useWorkspaces();
  const [workspace, setWorkspace] = useWorkspaceChoice({ workspaces, preferred: from.board });
  return (
    <WorkspaceScope workspace={workspace}>
      <NewTaskForm from={from} onWorkspace={setWorkspace} />
    </WorkspaceScope>
  );
}

function NewTaskForm({
  from,
  onWorkspace,
}: {
  from: OpenedFrom;
  onWorkspace: (workspace: string) => void;
}) {
  /** The chosen one, or "". */
  const workspace = useWorkspaceSlug();
  const { refresh: refreshWorkspaces } = useWorkspaces();
  const router = useRouter();
  const shown = useShown();
  const backHref = openedFromHref(from);
  const statusParam = useSearchParams().get("status");
  const { members, byId } = useWorkspaceMembers();
  const { user } = useCurrentUser();
  const labels = useTaskLabels();
  const [managingLabels, setManagingLabels] = useState(false);
  const [draft, setDraft] = useState<Draft>({
    title: "",
    description: "",
    status: isTaskStatus(statusParam) ? statusParam : "backlog",
    priority: "none",
    assigneeId: from.board === null ? user.id : null,
    labels: { workspace, ids: [] },
  });
  /** The user is a member wherever they can create a task; others may not be here. */
  const assigneeKnown = !draft.assigneeId || draft.assigneeId === user.id || members !== null;
  const assigneeId =
    draft.assigneeId === user.id || !members || byId.has(draft.assigneeId ?? "")
      ? draft.assigneeId
      : null;
  const labelIds = draft.labels.workspace === workspace ? draft.labels.ids : [];
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);

  const update = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  /** For `workspace`: one that was just created there may arrive after another was chosen. */
  const toggleLabel = (labelId: string, on: boolean) =>
    setDraft((current) => {
      const ids = current.labels.workspace === workspace ? current.labels.ids : [];
      const others = ids.filter((id) => id !== labelId);
      return { ...current, labels: { workspace, ids: on ? [...others, labelId] : others } };
    });

  // Text typed before the page hydrated (the title is focused at once) or put
  // back by the browser isn't in the draft yet: without this, "Create task"
  // stays disabled under a title that is there.
  useAdoptFieldText({ title: titleRef, description: descriptionRef }, draft, update);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving || !workspace || !assigneeKnown) return;
    const title = draft.title.replace(/\s+/g, " ").trim();
    if (!title) {
      setError("Give the task a title.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      // Assigning only records the assignee: they start a manager from the task page.
      const { description, status, priority } = draft;
      const { task } = await tasksApi.create(workspace, {
        title,
        description,
        status,
        priority,
        assigneeId,
        labelIds,
      });
      if (shown.current) {
        // Replace, so going back from the new task returns to where the form was opened.
        router.replace(taskHref(task.id), { state: from });
      } else {
        // The user left meanwhile. Going back to the form must not offer the same task again.
        update({ title: "", description: "" });
        setSaving(false);
      }
    } catch (err) {
      setError(messageOf(err, "Could not create the task."));
      setSaving(false);
      // The workspace may be gone: the select then says so.
      void refreshWorkspaces();
    }
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader
        title={
          <>
            <Link
              className="text-muted-foreground hover:text-foreground"
              href={backHref}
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
          href={backHref}
        >
          Cancel
        </Link>
        <Button disabled={saving || !workspace || !assigneeKnown || !draft.title.trim()} form="new-task" size="sm" type="submit">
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
            <WorkspaceSelect
              className="h-7 min-w-0 max-w-full rounded-md border-border px-2 text-xs"
              disabled={saving}
              onChange={onWorkspace}
              value={workspace || null}
            />
            <StatusPicker onChange={(status) => update({ status })} value={draft.status} />
            <PriorityPicker onChange={(priority) => update({ priority })} value={draft.priority} />
            {workspace && (
              <>
                <AssigneePicker
                  currentUser={user}
                  members={members}
                  onChange={(assigneeId) => update({ assigneeId })}
                  value={assigneeId}
                />
                <LabelPicker
                  labels={labels}
                  onManage={() => setManagingLabels(true)}
                  onToggle={toggleLabel}
                  value={labelIds}
                />
              </>
            )}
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
        onDeleted={(labelId) => toggleLabel(labelId, false)}
        onOpenChange={setManagingLabels}
        open={managingLabels}
      />
    </main>
  );
}
