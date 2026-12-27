import {
  ArchiveIcon,
  BotIcon,
  CheckIcon,
  CirclePlusIcon,
  EllipsisIcon,
  LinkIcon,
  PencilIcon,
  TagIcon,
  Trash2Icon,
  Undo2Icon,
  UserRoundIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import {
  type FormEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { MessageResponse } from "@/components/ai-elements/message";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { tasksApi } from "@/lib/tasks/client";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { WorkspaceMember } from "@/lib/workspaces/types";
import type { AgentDefinition } from "@apex/protocol/agents";
import {
  type StartTaskSessionResponse,
  TASK_LIMITS,
  type Task,
  type TaskActivity,
  type TaskActor,
  type TaskSession,
  type UpdateTaskRequest,
} from "@apex/protocol/tasks";

import { agentCompany } from "../agents/model-icon";
import { useCurrentUser } from "../auth/current-user-provider";
import { PageHeader } from "../page-header";
import { useWorkspaceMembers } from "../workspaces/use-workspace-members";
import { type TaskLabelsApi, useAgents, useHotkey, useTaskLabels } from "./hooks";
import { TaskAgent } from "./task-agent";
import { LabelChip, LabelDot, LabelPicker, ManageLabelsDialog } from "./task-labels";
import { AssigneePicker, memberRef, PriorityPicker, StatusPicker } from "./task-pickers";
import { TASK_SESSION_META, TaskSessionIcon } from "./task-session-meta";
import {
  AgentAvatar,
  fullDate,
  labelPatch,
  MemberAvatar,
  messageOf,
  PRIORITY_META,
  PriorityIcon,
  STATUS_META,
  StatusIcon,
  taskKey,
  timeAgo,
  withTaskPatch,
} from "./task-meta";

type LoadState = "loading" | "ready" | "not-found" | "error";

/** The tabs under the description: the manager's conversation, or the task's activity. */
type Tab = "agent" | "activity";

/** Wait this long after the manager's last change before reading the task again. */
const REFRESH_DELAY_MS = 400;

/** A task's page: edit it in place, follow its activity and comment on it. */
export function TaskDetail({ taskId }: { taskId: string }) {
  const workspace = useWorkspaceSlug();
  const router = useRouter();
  /** Your agents: the managers you start on tasks assigned to you. */
  const { agents } = useAgents();
  /** The workspace's members: who tasks are assigned to. */
  const { members, byId: memberById } = useWorkspaceMembers();
  const { user } = useCurrentUser();
  const labels = useTaskLabels();
  /** "Manage labels" is open. */
  const [managingLabels, setManagingLabels] = useState(false);
  const [task, setTask] = useState<Task | null>(null);
  const [activity, setActivity] = useState<TaskActivity[]>([]);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [copied, setCopied] = useState(false);
  /** The conversation of the manager working on the task (docs/task-sessions.md). */
  const [session, setSession] = useState<TaskSession | null>(null);
  /** The tab picked; until then, the agent's when a manager works on the task. */
  const [pickedTab, setTab] = useState<Tab | null>(null);
  const tab: Tab = pickedTab ?? (session ? "agent" : "activity");
  /** Shown above the page while assigning a manager couldn't start it. */
  const [notice, setNotice] = useState<string | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // (Re)load every time the page is shown, so it never shows a stale copy.
  useEffect(() => {
    let cancelled = false;
    tasksApi.get(workspace, taskId).then(
      (detail) => {
        if (cancelled) return;
        setTask(detail.task);
        setActivity(detail.activity);
        setSession(detail.session ?? null);
        setLoadState("ready");
      },
      (err) => {
        if (cancelled) return;
        setLoadState(err instanceof ApiError && err.status === 404 ? "not-found" : "error");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [taskId, workspace]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  /**
   * Read the task again after the manager changed something (its status, a
   * comment, the end of a run). Bursts of changes are read once.
   */
  const refresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      tasksApi.get(workspace, taskId).then(
        (detail) => {
          setTask(detail.task);
          setActivity(detail.activity);
          setSession(detail.session ?? null);
        },
        () => {} // The next change or a reload of the page catches up.
      );
    }, REFRESH_DELAY_MS);
  }, [taskId, workspace]);

  useEffect(
    () => () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    },
    []
  );

  /** A manager was started on the task (Start, or assigning it). */
  const started = useCallback((result: StartTaskSessionResponse) => {
    setTask(result.task);
    setActivity((current) => [
      ...current,
      ...result.activity.filter((entry) => !current.some((a) => a.id === entry.id)),
    ]);
    setSession(result.session);
    setNotice(null);
    setTab("agent");
  }, []);

  useHotkey(
    "Escape",
    () => router.push(workspaceHref(workspace, "/tasks")),
    !confirmDelete
  );

  /** Save a change, showing it right away. Resolves to whether it was saved. */
  const save = async (patch: UpdateTaskRequest): Promise<boolean> => {
    if (!task) return false;
    const previous = task;
    setTask(withTaskPatch(task, patch));
    setError(null);
    try {
      const result = await tasksApi.update(workspace, task.id, patch);
      setTask(result.task);
      setActivity((current) => [...current, ...result.activity]);
      // With `startSession`, assigning yourself starts your manager (docs/task-sessions.md).
      const start = result.start;
      if (start?.status === "started") {
        setSession(start.session);
        setNotice(null);
        setTab("agent");
      } else if (start?.status === "busy") {
        setSession(start.session);
        setNotice(start.message);
      } else if (start?.status === "failed") {
        setNotice(`Assigned, but the manager didn't start: ${start.message}`);
      }
      return true;
    } catch (err) {
      setTask(previous);
      setError(messageOf(err, "Could not save the change."));
      return false;
    }
  };

  const comment = async (body: string) => {
    if (!task) return;
    const created = await tasksApi.comment(workspace, task.id, body);
    setActivity((current) => [...current, created]);
    setTask((current) => current && { ...current, updatedAt: created.createdAt });
  };

  const removeComment = async (entry: TaskActivity) => {
    if (!task) return;
    setActivity((current) => current.filter((a) => a.id !== entry.id));
    try {
      await tasksApi.removeComment(workspace, task.id, entry.id);
    } catch (err) {
      setActivity((current) =>
        [...current, entry].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      );
      setError(messageOf(err, "Could not delete the comment."));
    }
  };

  const remove = async () => {
    if (!task) return;
    setDeleting(true);
    try {
      await tasksApi.remove(workspace, task.id);
      router.push(workspaceHref(workspace, "/tasks"));
    } catch (err) {
      setError(messageOf(err, "Could not delete the task."));
      setConfirmDelete(false);
      setDeleting(false);
    }
  };

  const copyLink = () => {
    navigator.clipboard.writeText(window.location.href).then(
      () => setCopied(true),
      () => setError("Could not copy the link.")
    );
  };

  const title = (
    <>
      <Link
        className="text-muted-foreground hover:text-foreground"
        href={workspaceHref(workspace, "/tasks")}
      >
        Tasks
      </Link>
      <span className="mx-1.5 text-muted-foreground">/</span>
      {task ? (
        <>
          <span className="font-mono text-muted-foreground">{taskKey(task)}</span>
          <span className="ml-2">{task.title}</span>
        </>
      ) : (
        "Task"
      )}
    </>
  );

  if (loadState === "not-found" || loadState === "error") {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <PageHeader title={title} />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="font-medium">
            {loadState === "not-found" ? "Task not found" : "Couldn't load this task"}
          </p>
          <p className="max-w-sm text-muted-foreground text-sm">
            {loadState === "not-found"
              ? "It may have been deleted, or it belongs to another workspace."
              : "Check that the API is reachable and try again."}
          </p>
          <Link
            className={buttonVariants({ variant: "outline" })}
            href={workspaceHref(workspace, "/tasks")}
          >
            Back to tasks
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title={title}>
        {task && (
          <>
            <Button
              aria-label="Copy link"
              onClick={copyLink}
              size="icon-sm"
              title={copied ? "Copied" : "Copy link"}
              variant="ghost"
            >
              {copied ? <CheckIcon /> : <LinkIcon />}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button aria-label="More actions" size="icon-sm" variant="ghost" />}
              >
                <EllipsisIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem onClick={copyLink}>
                  <LinkIcon />
                  Copy link
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void save({ archived: !task.archivedAt })}>
                  {task.archivedAt ? <Undo2Icon /> : <ArchiveIcon />}
                  {task.archivedAt ? "Restore task" : "Archive task"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => setConfirmDelete(true)} variant="destructive">
                  <Trash2Icon />
                  Delete task
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </PageHeader>

      {!task ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading task…
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="min-w-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-3xl px-5 pt-8 pb-16 sm:px-10">
              {error && (
                <div
                  className="mb-4 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-sm"
                  role="alert"
                >
                  <span className="min-w-0 flex-1">{error}</span>
                  <Button aria-label="Dismiss error" onClick={() => setError(null)} size="icon-xs" variant="ghost">
                    <XIcon />
                  </Button>
                </div>
              )}

              {notice && (
                <div
                  className="mb-4 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-amber-800 text-sm dark:text-amber-300"
                  role="status"
                >
                  <span className="min-w-0 flex-1">{notice}</span>
                  <Button aria-label="Dismiss" onClick={() => setNotice(null)} size="icon-xs" variant="ghost">
                    <XIcon />
                  </Button>
                </div>
              )}

              {task.archivedAt && (
                <div
                  className="mb-4 flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-muted-foreground text-sm"
                  role="status"
                >
                  <ArchiveIcon className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1">
                    This task is archived, so the board leaves it out. Its activity and the
                    manager’s conversation are still here.
                  </span>
                  <Button onClick={() => void save({ archived: false })} size="xs" variant="outline">
                    <Undo2Icon />
                    Restore
                  </Button>
                </div>
              )}

              <TitleEditor onSave={(value) => save({ title: value })} value={task.title} />

              <div className="mt-4 flex flex-wrap gap-1.5 lg:hidden">
                <StatusPicker onChange={(status) => void save({ status })} value={task.status} />
                <PriorityPicker onChange={(priority) => void save({ priority })} value={task.priority} />
                <AssigneePicker
                  currentUserId={user.id}
                  members={members}
                  onChange={(assigneeId) => void save({ assigneeId })}
                  value={task.assigneeId}
                />
                <LabelPicker
                  labels={labels}
                  onManage={() => setManagingLabels(true)}
                  onToggle={(labelId, on) => void save(labelPatch(labelId, on))}
                  value={task.labelIds}
                />
              </div>

              <div className="mt-5">
                <DescriptionEditor
                  onSave={(value) => save({ description: value })}
                  value={task.description}
                />
              </div>

              <section className="mt-12 border-t pt-4">
                <div aria-label="Task sections" className="mb-5 flex items-center gap-1" role="tablist">
                  <TabButton
                    controls="task-tab-agent"
                    onSelect={() => setTab("agent")}
                    selected={tab === "agent"}
                  >
                    <WorkflowIcon className="size-3.5" />
                    Agent
                    {session && <TaskSessionIcon state={session.state} />}
                  </TabButton>
                  <TabButton
                    controls="task-tab-activity"
                    onSelect={() => setTab("activity")}
                    selected={tab === "activity"}
                  >
                    Activity
                    <span className="text-muted-foreground text-xs tabular-nums">{activity.length}</span>
                  </TabButton>
                </div>
                {/* Both stay mounted, so switching tabs keeps the conversation's stream and draft. */}
                <div hidden={tab !== "agent"} id="task-tab-agent" role="tabpanel">
                  <TaskAgent
                    agents={agents}
                    assigneeName={
                      task.assigneeId ? (memberById.get(task.assigneeId)?.name ?? null) : null
                    }
                    onChanged={refresh}
                    onStarted={started}
                    session={session}
                    task={task}
                  />
                </div>
                <div hidden={tab !== "activity"} id="task-tab-activity" role="tabpanel">
                  <ActivityFeed
                    activity={activity}
                    agents={agents}
                    members={memberById}
                    onDeleteComment={removeComment}
                    onOpenAgent={() => setTab("agent")}
                  />
                  <div className="mt-6">
                    <CommentComposer onSubmit={comment} />
                  </div>
                </div>
              </section>
            </div>
          </div>

          <aside className="hidden w-72 shrink-0 overflow-y-auto border-l bg-sidebar/30 lg:block">
            <PropertiesPanel
              currentUserId={user.id}
              labels={labels}
              members={members}
              onManageLabels={() => setManagingLabels(true)}
              onOpenAgent={() => setTab("agent")}
              onSave={save}
              session={session}
              task={task}
            />
          </aside>
        </div>
      )}

      <ManageLabelsDialog
        labels={labels}
        onDeleted={(labelId) =>
          setTask(
            (current) =>
              current && { ...current, labelIds: current.labelIds.filter((id) => id !== labelId) }
          )
        }
        onOpenChange={setManagingLabels}
        open={managingLabels}
      />

      <Dialog onOpenChange={setConfirmDelete} open={confirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Delete {task ? taskKey(task) : "this task"}?
            </DialogTitle>
            <DialogDescription>
              “{task?.title}” and its activity and comments are deleted for good. Its number is not
              reused.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button disabled={deleting} onClick={remove} variant="destructive">
              {deleting && <Spinner className="size-3.5" />}
              Delete task
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function TabButton({
  selected,
  onSelect,
  controls,
  children,
}: {
  selected: boolean;
  onSelect: () => void;
  controls: string;
  children: ReactNode;
}) {
  return (
    <button
      aria-controls={controls}
      aria-selected={selected}
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 font-medium text-sm transition-colors",
        selected ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
      )}
      onClick={onSelect}
      role="tab"
      type="button"
    >
      {children}
    </button>
  );
}

function PropertiesPanel({
  task,
  members,
  currentUserId,
  labels,
  session,
  onSave,
  onOpenAgent,
  onManageLabels,
}: {
  task: Task;
  /** The workspace's members, the possible assignees; `null` while loading. */
  members: WorkspaceMember[] | null;
  currentUserId: string;
  labels: TaskLabelsApi;
  session: TaskSession | null;
  onSave: (patch: UpdateTaskRequest) => Promise<boolean>;
  onOpenAgent: () => void;
  onManageLabels: () => void;
}) {
  return (
    <div className="space-y-6 px-3 py-5">
      <section>
        <h3 className="mb-1.5 px-2 font-medium text-muted-foreground text-xs">Properties</h3>
        <dl className="space-y-0.5">
          <Property label="Status">
            <StatusPicker onChange={(status) => void onSave({ status })} value={task.status} variant="field" />
          </Property>
          <Property label="Priority">
            <PriorityPicker
              onChange={(priority) => void onSave({ priority })}
              value={task.priority}
              variant="field"
            />
          </Property>
          <Property label="Assignee">
            <AssigneePicker
              currentUserId={currentUserId}
              members={members}
              onChange={(assigneeId) => void onSave({ assigneeId })}
              value={task.assigneeId}
              variant="field"
            />
          </Property>
          <Property label="Labels">
            <LabelPicker
              align="end"
              labels={labels}
              onManage={onManageLabels}
              onToggle={(labelId, on) => void onSave(labelPatch(labelId, on))}
              value={task.labelIds}
              variant="field"
            />
          </Property>
          {session && (
            <Property label="Manager">
              <button
                className="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm transition-colors hover:bg-muted"
                onClick={onOpenAgent}
                title="Show the manager's conversation"
                type="button"
              >
                <TaskSessionIcon state={session.state} />
                <span className="truncate">{TASK_SESSION_META[session.state].label}</span>
              </button>
            </Property>
          )}
        </dl>
      </section>
      <section>
        <h3 className="mb-1.5 px-2 font-medium text-muted-foreground text-xs">Details</h3>
        <dl className="space-y-0.5 text-sm">
          <Property label="Key">
            <span className="px-2 font-mono text-[13px]">{taskKey(task)}</span>
          </Property>
          <Property label="Created">
            <time className="px-2" dateTime={task.createdAt} title={fullDate(task.createdAt)}>
              {timeAgo(task.createdAt)}
            </time>
          </Property>
          <Property label="Updated">
            <time className="px-2" dateTime={task.updatedAt} title={fullDate(task.updatedAt)}>
              {timeAgo(task.updatedAt)}
            </time>
          </Property>
          {task.completedAt && (
            <Property label="Completed">
              <time className="px-2" dateTime={task.completedAt} title={fullDate(task.completedAt)}>
                {timeAgo(task.completedAt)}
              </time>
            </Property>
          )}
        </dl>
      </section>
    </div>
  );
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-h-8 grid-cols-[5.5rem_minmax(0,1fr)] items-center">
      <dt className="px-2 text-muted-foreground text-xs">{label}</dt>
      <dd className="flex min-w-0">{children}</dd>
    </div>
  );
}

/** The title, edited in place. Saves on Enter or when it loses focus; Esc reverts. */
function TitleEditor({ value, onSave }: { value: string; onSave: (title: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState(value);
  // Follow the saved title (after a save, a reload or a rollback).
  const [synced, setSynced] = useState(value);
  if (synced !== value) {
    setSynced(value);
    setDraft(value);
  }

  const commit = async () => {
    const next = draft.replace(/\s+/g, " ").trim();
    if (!next || next === value) {
      setDraft(value);
      return;
    }
    if (!(await onSave(next))) setDraft(value);
  };

  return (
    <Textarea
      aria-label="Title"
      className="min-h-0 resize-none overflow-hidden rounded-md border-0 bg-transparent px-0 py-0 font-semibold text-2xl leading-tight tracking-tight shadow-none focus-visible:ring-0 md:text-2xl dark:bg-transparent"
      maxLength={TASK_LIMITS.title}
      onBlur={() => void commit()}
      onChange={(e) => setDraft(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          setDraft(value);
          // Blur after the revert has rendered, so `commit` sees no change.
          const target = e.currentTarget;
          requestAnimationFrame(() => target.blur());
        }
      }}
      placeholder="Task title"
      rows={1}
      value={draft}
    />
  );
}

/** The description: rendered Markdown; click it to edit. */
function DescriptionEditor({
  value,
  onSave,
}: {
  value: string;
  onSave: (description: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);

  const start = () => {
    setDraft(value);
    setEditing(true);
  };
  const cancel = () => {
    setDraft(value);
    setEditing(false);
  };
  const commit = async () => {
    if (draft.trim() === value) {
      setEditing(false);
      return;
    }
    setSaving(true);
    const ok = await onSave(draft);
    setSaving(false);
    if (ok) setEditing(false);
  };

  if (editing) {
    return (
      <div className="rounded-lg border bg-card/60 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30">
        <Textarea
          aria-label="Description"
          autoFocus
          className="max-h-[60vh] min-h-40 resize-none border-0 bg-transparent px-3 py-2.5 text-sm leading-relaxed shadow-none focus-visible:ring-0 dark:bg-transparent"
          maxLength={TASK_LIMITS.description}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancel();
            }
          }}
          placeholder="Add context, links or acceptance criteria. Markdown is supported."
          value={draft}
        />
        <div className="flex items-center gap-2 border-t px-2 py-1.5">
          <span className="px-1 text-[11px] text-muted-foreground">
            Markdown · <kbd className="font-mono">Ctrl/⌘ Enter</kbd> to save
          </span>
          <Button className="ml-auto" disabled={saving} onClick={cancel} size="sm" variant="ghost">
            Cancel
          </Button>
          <Button disabled={saving} onClick={() => void commit()} size="sm">
            {saving && <Spinner className="size-3" />}
            Save
          </Button>
        </div>
      </div>
    );
  }

  if (!value) {
    return (
      <button
        className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-2 text-left text-muted-foreground text-sm transition-colors hover:bg-muted/40 hover:text-foreground"
        onClick={start}
        type="button"
      >
        <PencilIcon className="size-3.5" />
        Add a description…
      </button>
    );
  }

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    // Follow links and keep text selections instead of starting to edit.
    if ((event.target as HTMLElement).closest("a,button")) return;
    if (window.getSelection()?.toString()) return;
    start();
  };

  return (
    <div className="group/desc -mx-3 relative cursor-text rounded-lg px-3 py-2 transition-colors hover:bg-muted/30">
      {/* Clicking the text is a shortcut; the Edit button is the keyboard way in. */}
      <div onClick={onClick}>
        <MessageResponse className="text-[14px] text-foreground/90 leading-relaxed">{value}</MessageResponse>
      </div>
      <Button
        aria-label="Edit description"
        className="absolute top-1.5 right-1.5 opacity-0 focus-visible:opacity-100 group-hover/desc:opacity-100"
        onClick={start}
        size="icon-xs"
        variant="ghost"
      >
        <PencilIcon />
      </Button>
    </div>
  );
}

function YouAvatar() {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
      <UserRoundIcon className="size-3" />
    </span>
  );
}

function AgentActorAvatar({ agent }: { agent: AgentDefinition | null }) {
  const company = agentCompany(agent);
  return (
    <span
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full",
        company ? company.tint : "bg-primary/10 text-primary"
      )}
    >
      {company ? (
        <company.Logo className={cn("size-3.5", company.color)} />
      ) : (
        <BotIcon className="size-3" />
      )}
    </span>
  );
}

function ActorName({ actor }: { actor: TaskActor }) {
  const workspace = useWorkspaceSlug();
  if (actor.kind === "user") return <span className="font-medium text-foreground">You</span>;
  return (
    <Link
      className="font-medium text-foreground underline-offset-4 hover:underline"
      href={workspaceHref(workspace, `/sessions/${actor.sessionId}`)}
    >
      {actor.agent.name}
    </Link>
  );
}

function ActivityFeed({
  activity,
  agents,
  members,
  onDeleteComment,
  onOpenAgent,
}: {
  activity: TaskActivity[];
  /** Your agents, for the model icon of whoever wrote an entry. */
  agents: AgentDefinition[] | null;
  /** The workspace's members by user id, for assignee avatars. */
  members: Map<string, WorkspaceMember>;
  onDeleteComment: (entry: TaskActivity) => void;
  /** Show the manager's conversation (the Agent tab). */
  onOpenAgent: () => void;
}) {
  const workspace = useWorkspaceSlug();
  const agentById = new Map((agents ?? []).map((agent) => [agent.id, agent]));
  const fullAgent = (ref: { id: string } | null) => (ref ? (agentById.get(ref.id) ?? null) : null);
  return (
    <ol className="relative space-y-4 before:absolute before:top-2 before:bottom-2 before:left-[9.5px] before:w-px before:bg-border">
      {activity.map((entry) =>
        entry.kind === "comment" ? (
          <li className="relative flex gap-3" key={entry.id}>
            <span className="relative mt-2 rounded-full bg-background ring-4 ring-background">
              {entry.actor.kind === "agent" ? (
                <AgentActorAvatar agent={fullAgent(entry.actor.agent)} />
              ) : (
                <YouAvatar />
              )}
            </span>
            <div className="group/comment min-w-0 flex-1 rounded-lg border bg-card">
              <div className="flex h-9 items-center gap-2 pr-1.5 pl-3 text-xs">
                <ActorName actor={entry.actor} />
                <time className="text-muted-foreground" dateTime={entry.createdAt} title={fullDate(entry.createdAt)}>
                  {timeAgo(entry.createdAt)}
                </time>
                <Button
                  aria-label="Delete comment"
                  className="ml-auto text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover/comment:opacity-100"
                  onClick={() => onDeleteComment(entry)}
                  size="icon-xs"
                  title="Delete comment"
                  variant="ghost"
                >
                  <Trash2Icon />
                </Button>
              </div>
              <div className="px-3 pb-3 text-sm">
                <MessageResponse className="leading-relaxed">{entry.body}</MessageResponse>
              </div>
            </div>
          </li>
        ) : (
          <li className="relative flex items-center gap-3 text-[13px] text-muted-foreground" key={entry.id}>
            <span className="relative flex size-5 shrink-0 items-center justify-center rounded-full bg-background ring-4 ring-background">
              <EventIcon agents={agentById} entry={entry} members={members} />
            </span>
            <p className="min-w-0 flex-1 leading-5">
              {entry.kind === "session" ? (
                <>
                  <span className="font-medium text-foreground">{entry.agent.name}</span>{" "}
                  started working on this <span>·</span>{" "}
                  <button
                    className="underline-offset-4 hover:text-foreground hover:underline"
                    onClick={onOpenAgent}
                    type="button"
                  >
                    view conversation
                  </button>
                </>
              ) : entry.kind === "subagent" ? (
                <>
                  <Link
                    className="font-medium text-foreground underline-offset-4 hover:underline"
                    href={workspaceHref(workspace, `/sessions/${entry.sessionId}`)}
                  >
                    {entry.agent.name}
                  </Link>{" "}
                  {describeSubagent(entry.status)}{" "}
                  <span>·</span>{" "}
                  <Link
                    className="underline-offset-4 hover:text-foreground hover:underline"
                    href={workspaceHref(workspace, `/sessions/${entry.sessionId}`)}
                  >
                    view session
                  </Link>
                </>
              ) : (
                <>
                  <ActorName actor={entry.actor} /> {describe(entry)}
                </>
              )}
              <span className="mx-1.5">·</span>
              <time dateTime={entry.createdAt} title={fullDate(entry.createdAt)}>
                {timeAgo(entry.createdAt)}
              </time>
            </p>
          </li>
        )
      )}
    </ol>
  );
}

function EventIcon({
  entry,
  agents,
  members,
}: {
  entry: TaskActivity;
  agents: Map<string, AgentDefinition>;
  members: Map<string, WorkspaceMember>;
}) {
  const fullAgent = (ref: { id: string } | null | undefined): AgentDefinition | null =>
    ref ? (agents.get(ref.id) ?? null) : null;
  switch (entry.kind) {
    case "status":
      return <StatusIcon status={entry.to} />;
    case "priority":
      return <PriorityIcon priority={entry.to} />;
    case "assignee": {
      // Entries from when agents owned tasks name an agent (`agent: true`).
      if (entry.to?.agent) return <AgentAvatar agent={fullAgent(entry.to) ?? entry.to} size="xs" />;
      const member = entry.to ? members.get(entry.to.id) : undefined;
      return <MemberAvatar member={member ? memberRef(member) : entry.to} size="xs" />;
    }
    case "title":
      return <PencilIcon className="size-3.5" />;
    case "labels": {
      const first = entry.added[0] ?? entry.removed[0];
      return first ? <LabelDot className="size-2.5" color={first.color} /> : <TagIcon className="size-3.5" />;
    }
    case "subagent":
    case "session": {
      const company = agentCompany(fullAgent(entry.agent));
      if (!company) {
        return entry.kind === "subagent" ? (
          <BotIcon className="size-3.5" />
        ) : (
          <WorkflowIcon className="size-3.5" />
        );
      }
      return <company.Logo className={cn("size-3.5", company.color)} />;
    }
    default:
      return <CirclePlusIcon className="size-3.5" />;
  }
}

function describeSubagent(
  status: Extract<TaskActivity, { kind: "subagent" }>["status"]
) {
  switch (status) {
    case "queued":
    case "running":
      return "started working on this";
    case "completed":
      return "finished this work";
    case "cancelled":
      return "was cancelled while working on this";
    case "failed":
      return "finished (failed)";
  }
}

/** "added bug and frontend and removed docs", with each label as a chip. */
function describeLabels(entry: Extract<TaskActivity, { kind: "labels" }>): ReactNode {
  const chips = (list: typeof entry.added) => (
    <span className="inline-flex flex-wrap items-center gap-1 align-middle">
      {list.map((label) => (
        <LabelChip key={label.id} label={label} />
      ))}
    </span>
  );
  const noun = (list: typeof entry.added) => (list.length === 1 ? "the label" : "the labels");
  if (!entry.removed.length) {
    return (
      <>
        added {noun(entry.added)} {chips(entry.added)}
      </>
    );
  }
  if (!entry.added.length) {
    return (
      <>
        removed {noun(entry.removed)} {chips(entry.removed)}
      </>
    );
  }
  return (
    <>
      added {chips(entry.added)} and removed {chips(entry.removed)}
    </>
  );
}

function Strong({ children }: { children: ReactNode }) {
  return <span className="font-medium text-foreground/90">{children}</span>;
}

function describe(entry: TaskActivity): ReactNode {
  switch (entry.kind) {
    case "created":
      return "created the task";
    case "status":
      return (
        <>
          moved it from <Strong>{STATUS_META[entry.from].label}</Strong> to{" "}
          <Strong>{STATUS_META[entry.to].label}</Strong>
        </>
      );
    case "priority":
      if (entry.to === "none") return "removed the priority";
      if (entry.from === "none") {
        return (
          <>
            set the priority to <Strong>{PRIORITY_META[entry.to].label}</Strong>
          </>
        );
      }
      return (
        <>
          changed the priority from <Strong>{PRIORITY_META[entry.from].label}</Strong> to{" "}
          <Strong>{PRIORITY_META[entry.to].label}</Strong>
        </>
      );
    case "assignee":
      if (!entry.to) {
        return (
          <>
            unassigned <Strong>{entry.from?.name ?? "the assignee"}</Strong>
          </>
        );
      }
      if (!entry.from) {
        return (
          <>
            assigned it to <Strong>{entry.to.name}</Strong>
          </>
        );
      }
      return (
        <>
          reassigned it from <Strong>{entry.from.name}</Strong> to <Strong>{entry.to.name}</Strong>
        </>
      );
    case "title":
      return (
        <>
          renamed it to <Strong>“{entry.to}”</Strong>
        </>
      );
    case "labels":
      return describeLabels(entry);
    case "subagent":
      return describeSubagent(entry.status);
    case "session":
      return "started working on this";
    default:
      return null;
  }
}

function CommentComposer({ onSubmit }: { onSubmit: (body: string) => Promise<void> }) {
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = body.trim();
    if (!value || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSubmit(value);
      setBody("");
    } catch (err) {
      setError(messageOf(err, "Could not post the comment."));
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      className="rounded-lg border bg-card/60 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30"
      onSubmit={submit}
    >
      <Textarea
        aria-label="Comment"
        className="max-h-72 min-h-20 resize-none border-0 bg-transparent px-3 py-2.5 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
        maxLength={TASK_LIMITS.comment}
        onChange={(e) => setBody(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
        }}
        placeholder="Leave a comment…"
        value={body}
      />
      {error && <p className="px-3 pb-1 text-destructive text-xs">{error}</p>}
      <div className="flex items-center gap-2 px-2 pb-2">
        <span className="px-1 text-[11px] text-muted-foreground">
          Markdown · <kbd className="font-mono">Ctrl/⌘ Enter</kbd> to send
        </span>
        <Button className="ml-auto" disabled={!body.trim() || sending} size="sm" type="submit">
          {sending && <Spinner className="size-3" />}
          Comment
        </Button>
      </div>
    </form>
  );
}
