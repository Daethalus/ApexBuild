import {
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  WorkflowIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { type FormEvent, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { isWorkspaceAdmin } from "@/lib/workspaces/types";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import { workflowsApi } from "@/lib/workflows/client";
import { MAX_WORKFLOW_NAME_CHARS, type WorkflowSummary } from "@apex/protocol/workflows";

import { PageHeader } from "../page-header";
import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import {
  DeleteWorkflowDialog,
  fullDate,
  messageOf,
  PausedBadge,
  RunStatusBadge,
  timeAgo,
  timeUntil,
} from "./shared";

export function WorkflowsScreen() {
  const workspace = useWorkspaceSlug();
  const { role } = useWorkspaces();
  const { user } = useCurrentUser();
  /** Creating, editing, pausing and deleting are admin-only; members can run. */
  const canManage = role !== null && isWorkspaceAdmin(role);
  const [workflows, setWorkflows] = useState<WorkflowSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  /** The workflow whose on/off toggle or delete is in flight. */
  const [pendingId, setPendingId] = useState<string | null>(null);
  /** The workflow a delete press is confirming. */
  const [confirmDelete, setConfirmDelete] = useState<WorkflowSummary | null>(null);
  /** Bumped to retry after a failed load. */
  const [reloadKey, setReloadKey] = useState(0);

  // Runs again whenever the page is shown, so runs started elsewhere show up.
  useEffect(() => {
    let cancelled = false;
    workflowsApi.list(workspace).then(
      (list) => {
        if (cancelled) return;
        setWorkflows(list);
        setError(null);
      },
      (err) => {
        if (!cancelled) setError(messageOf(err, "Couldn't load the workflows"));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [reloadKey, workspace]);

  const retry = () => {
    setError(null);
    setReloadKey((k) => k + 1);
  };

  /**
   * Turn a workflow on or off. The row flips right away (the API is the
   * authority on the schedule, so the answer replaces it) and reverts on error.
   */
  const toggleActive = async (workflow: WorkflowSummary) => {
    if (pendingId) return;
    setPendingId(workflow.id);
    setError(null);
    setWorkflows(
      (current) =>
        current?.map((item) =>
          item.id === workflow.id ? { ...item, active: !item.active } : item
        ) ?? current
    );
    try {
      const updated = await workflowsApi.update(workspace, workflow.id, {
        active: !workflow.active,
      });
      setWorkflows(
        (current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? current
      );
    } catch (err) {
      setWorkflows(
        (current) =>
          current?.map((item) =>
            item.id === workflow.id ? { ...item, active: workflow.active } : item
          ) ?? current
      );
      setError(messageOf(err, "Couldn't change the workflow"));
    } finally {
      setPendingId(null);
    }
  };

  /** Delete a workflow (after its confirm dialog); the row leaves the list. */
  const remove = async (workflow: WorkflowSummary) => {
    if (pendingId) return;
    setPendingId(workflow.id);
    setError(null);
    try {
      await workflowsApi.remove(workspace, workflow.id);
      setConfirmDelete(null);
      setWorkflows((current) => current?.filter((item) => item.id !== workflow.id) ?? current);
    } catch (err) {
      setError(messageOf(err, "Couldn't delete the workflow"));
    } finally {
      setPendingId(null);
    }
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="Workflows">
        {canManage && (
          <Button onClick={() => setCreating(true)} size="sm">
            <PlusIcon />
            New workflow
          </Button>
        )}
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl space-y-6 px-4 py-6">
          <p className="max-w-2xl text-muted-foreground text-sm">
            A workflow runs a chain of agents. Start one by hand, on a schedule, from a webhook
            link, or when a task on the board changes; each agent node sends its prompt to a
            workspace agent and waits for the reply.
          </p>

          {error && (
            <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <span className="text-destructive">
                {workflows ? "Couldn't change the workflows" : "Couldn't load the workflows"}:{" "}
                {error}
              </span>
              <Button className="ml-auto" onClick={retry} size="sm" variant="outline">
                <RefreshCwIcon />
                Retry
              </Button>
            </div>
          )}
          {!workflows && !error && (
            <p className="text-muted-foreground text-sm">Loading workflows…</p>
          )}

          {workflows &&
            (workflows.length ? (
              <ul className="divide-y rounded-xl border bg-card">
                {workflows.map((workflow) => (
                  <WorkflowRow
                    canManage={canManage}
                    handoverToMe={workflow.handover?.to.id === user.id}
                    key={workflow.id}
                    onDelete={() => setConfirmDelete(workflow)}
                    onToggle={() => void toggleActive(workflow)}
                    pending={pendingId === workflow.id}
                    workflow={workflow}
                  />
                ))}
              </ul>
            ) : (
              <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed p-8 text-center">
                <div className="flex size-12 items-center justify-center rounded-xl border bg-muted/50 text-muted-foreground">
                  <WorkflowIcon className="size-6" />
                </div>
                <h2 className="font-semibold text-lg">No workflows yet</h2>
                <p className="max-w-sm text-muted-foreground text-sm">
                  Create one, add the agents it should run, then pick what starts it: Run, a
                  schedule, a webhook link or a task change.
                </p>
              </div>
            ))}
        </div>
      </div>

      <Dialog onOpenChange={setCreating} open={creating}>
        {creating && <NewWorkflowDialog onClose={() => setCreating(false)} />}
      </Dialog>

      <Dialog
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(null);
        }}
        open={confirmDelete !== null}
      >
        {confirmDelete && (
          <DeleteWorkflowDialog
            busy={pendingId === confirmDelete.id}
            name={confirmDelete.name}
            onDelete={() => void remove(confirmDelete)}
          />
        )}
      </Dialog>
    </main>
  );
}

function WorkflowRow({
  workflow,
  canManage,
  handoverToMe,
  pending,
  onToggle,
  onDelete,
}: {
  workflow: WorkflowSummary;
  /** Whether the viewer may pause or delete the workflow (workspace admins). */
  canManage: boolean;
  /** The workflow was handed to the viewer to take over. */
  handoverToMe: boolean;
  /** A toggle or delete for this row is in flight. */
  pending: boolean;
  onToggle: () => void;
  onDelete: () => void;
}) {
  const workspace = useWorkspaceSlug();
  const { lastRun } = workflow;
  return (
    <li className="relative flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/40">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <WorkflowIcon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <Link
            className="block truncate font-medium text-sm outline-none after:absolute after:inset-0"
            href={workspaceHref(workspace, `/workflows/${workflow.id}`)}
          >
            {workflow.name}
          </Link>
          {!workflow.active && <PausedBadge />}
          {workflow.handover && (
            <span
              className="inline-flex h-5 shrink-0 items-center rounded-full bg-amber-500/10 px-2 font-medium text-[11px] text-amber-700 dark:text-amber-400"
              title={
                handoverToMe
                  ? "You were asked to take this workflow over: open it to accept"
                  : `Waiting for ${workflow.handover.to.name} to take this workflow over`
              }
            >
              {handoverToMe ? "Take over requested" : `Handover to ${workflow.handover.to.name}`}
            </span>
          )}
        </div>
        <p className="truncate text-muted-foreground text-xs">
          {workflow.trigger.description}
          {workflow.trigger.kind === "webhook" && !workflow.trigger.webhook.configured && (
            <span className="text-amber-600 dark:text-amber-400"> · no link yet</span>
          )}
          {workflow.description ? ` · ${workflow.description}` : ""}
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <time
          className="text-muted-foreground text-xs"
          dateTime={workflow.updatedAt}
          title={`Updated ${fullDate(workflow.updatedAt)}`}
        >
          {timeAgo(workflow.updatedAt)}
        </time>
        {workflow.active && workflow.trigger.kind === "schedule" && workflow.trigger.nextRunAt && (
          <span
            className="text-muted-foreground text-xs"
            title={`Next run ${fullDate(workflow.trigger.nextRunAt)}`}
          >
            {/* Due, and blocked by a run that is still going: it starts after that one. */}
            {lastRun?.status === "running" && Date.parse(workflow.trigger.nextRunAt) <= Date.now()
              ? "Next queued"
              : `Next ${timeUntil(workflow.trigger.nextRunAt)}`}
          </span>
        )}
        {lastRun ? (
          <span className="flex items-center gap-1.5">
            <RunStatusBadge status={lastRun.status} />
            <time
              className="text-muted-foreground text-xs tabular-nums"
              dateTime={lastRun.startedAt}
              title={`Last run started ${fullDate(lastRun.startedAt)}`}
            >
              {timeAgo(lastRun.startedAt)}
            </time>
          </span>
        ) : (
          <span className="text-muted-foreground text-xs">Never run</span>
        )}
      </div>
      {/* Above the row-wide link overlay, so the presses reach the buttons. */}
      {canManage && (
        <div className="relative z-10 flex shrink-0 items-center gap-1">
          <Button
            aria-label={workflow.active ? "Pause the workflow" : "Turn the workflow on"}
            disabled={pending}
            onClick={onToggle}
            size="icon-sm"
            title={
              workflow.active
                ? "Pause: its schedule, webhook, task and session triggers stop starting runs"
                : "Turn on: its triggers start runs again"
            }
            variant="ghost"
          >
            {workflow.active ? <PauseIcon /> : <PlayIcon />}
          </Button>
          <Button
            aria-label="Delete the workflow"
            disabled={pending}
            onClick={onDelete}
            size="icon-sm"
            title="Delete…"
            variant="ghost"
          >
            <Trash2Icon />
          </Button>
        </div>
      )}
    </li>
  );
}

function NewWorkflowDialog({ onClose }: { onClose: () => void }) {
  const workspace = useWorkspaceSlug();
  const router = useRouter();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Give the workflow a name.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const workflow = await workflowsApi.create(workspace, { name: trimmed });
      router.push(workspaceHref(workspace, `/workflows/${workflow.id}`));
    } catch (err) {
      setError(messageOf(err, "Couldn't create the workflow"));
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md" showCloseButton={!saving}>
      <form className="space-y-5" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle>New workflow</DialogTitle>
          <DialogDescription>
            Start with a manual trigger, then add the agents the workflow runs in order. You can
            switch the trigger to a schedule, a webhook or a task event later.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="new-workflow-name">
            Name
          </label>
          <Input
            autoFocus
            disabled={saving}
            id="new-workflow-name"
            maxLength={MAX_WORKFLOW_NAME_CHARS}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Weekly research digest"
            value={name}
          />
        </div>
        {error && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button disabled={saving} onClick={onClose} type="button" variant="outline">
            Cancel
          </Button>
          <Button disabled={saving} type="submit">
            {saving && <Spinner />}
            Create workflow
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
