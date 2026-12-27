import { PlusIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import Link from "@/lib/link";
import { tasksApi } from "@/lib/tasks/client";
import { workspaceHome } from "@/lib/workspaces/links";
import { useListsByWorkspace } from "@/lib/workspaces/use-lists-by-workspace";
import type { WorkspaceRef } from "@apex/protocol/sessions";
import type { TaskLabel, UpdateTaskRequest } from "@apex/protocol/tasks";

import { useCurrentUser } from "../auth/current-user-provider";
import { CreateWorkspaceDialog } from "../workspaces/create-workspace-dialog";
import { loadMembers } from "../workspaces/use-workspace-members";
import { WorkspaceTile } from "../workspaces/workspace-tile";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import type { FilterOptions } from "./task-filter-menu";
import type { ListedTask, TaskFilters } from "./task-meta";
import type { TaskOptions } from "./task-options";
import { CreateTaskLink, NoTasks, TasksView } from "./tasks-view";
import { useTaskList } from "./use-task-list";

const NEW_TASK = { board: null };

/** The boards an empty page links to; the sidebar has them all. */
const BOARDS_SHOWN = 5;

/** Its slug. Every task of the account's list says its workspace. */
const slugOf = (task: ListedTask) => task.workspace?.slug ?? "";

/** The tasks assigned to the user, of every workspace. */
export function MyTasksScreen() {
  const { user } = useCurrentUser();
  /** The labels that came with the tasks: those of the tasks' workspaces. */
  const [labels, setLabels] = useState<TaskLabel[]>([]);
  const list = useTaskList(
    useCallback(async (options: { includeArchived: boolean }) => {
      const loaded = await tasksApi.mine(options);
      setLabels(loaded.labels);
      return loaded;
    }, [])
  );
  const { patchTask, setNotice } = list;
  // A task handed over goes at once, and comes back if that failed.
  const tasks = useMemo(
    () => list.tasks?.filter((task) => task.assigneeId === user.id) ?? null,
    [list.tasks, user.id]
  );

  // What the menus of a task offer is its workspace's. It is loaded once per
  // workspace, when a menu that needs it opens.
  const members = useListsByWorkspace(loadMembers);
  const workspaceLabels = useListsByWorkspace(tasksApi.labels);
  const labelsById = useMemo(() => {
    const loaded = Object.values(workspaceLabels.lists).flatMap(({ list }) => list ?? []);
    return new Map([...loaded, ...labels].map((label) => [label.id, label]));
  }, [labels, workspaceLabels.lists]);

  const options: TaskOptions = {
    currentUser: user,
    labelsById,
    labels: (task) => ({
      ...workspaceLabels.of(slugOf(task)),
      onOpen: () => workspaceLabels.need(slugOf(task)),
    }),
    members: (task) => ({
      ...members.of(slugOf(task)),
      onOpen: () => members.need(slugOf(task)),
    }),
  };

  const { workspaces, refresh: refreshWorkspaces } = useWorkspaces();
  // One joined or lost elsewhere changes the tasks, and so what is said about them.
  useEffect(() => void refreshWorkspaces(), [refreshWorkspaces]);
  const filterOptions = useCallback(
    (filters: TaskFilters): FilterOptions => {
      // Only what some task has can match, and what is chosen stays to be unchosen.
      const byId = new Map<string, WorkspaceRef>((workspaces ?? []).map((w) => [w.id, w]));
      const usedWorkspaces = new Set(filters.workspaces);
      const usedLabels = new Set(filters.labels);
      /** Whose each label is: they don't say so themselves. */
      const owners = new Map<string, string>();
      for (const workspace of byId.values()) {
        for (const label of workspaceLabels.lists[workspace.slug]?.list ?? []) {
          owners.set(label.id, workspace.id);
        }
      }
      for (const { workspace, labelIds } of tasks ?? []) {
        if (!workspace) continue;
        byId.set(workspace.id, workspace);
        usedWorkspaces.add(workspace.id);
        for (const id of labelIds) {
          usedLabels.add(id);
          owners.set(id, workspace.id);
        }
      }
      const known = [...byId.values()];
      return {
        workspaces: known.filter(({ id }) => usedWorkspaces.has(id)),
        labels: known.flatMap((workspace) => {
          const own = [...labelsById.values()]
            .filter(({ id }) => usedLabels.has(id) && owners.get(id) === workspace.id)
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
          return own.length ? [{ workspace, labels: own }] : [];
        }),
      };
    },
    [labelsById, tasks, workspaceLabels.lists, workspaces]
  );

  const patch = async (task: ListedTask, change: UpdateTaskRequest) => {
    const saved = await patchTask(task, change);
    if (!saved || saved.assigneeId === user.id) return;
    const to = members.of(slugOf(task)).list?.find((member) => member.userId === saved.assigneeId);
    setNotice({
      text: saved.assigneeId
        ? `“${task.title}” is now assigned to ${to?.name ?? "someone else"}.`
        : `“${task.title}” is no longer assigned to you.`,
      task: saved,
    });
  };

  return (
    <TasksView
      empty={
        workspaces?.length === 0 ? (
          <NoWorkspace />
        ) : (
          <NoTasks
            onShowArchived={list.showArchived ? null : () => list.setShowArchived(true)}
            text="The tasks assigned to you show up here, from every workspace. Create one, or take one from a workspace's board."
            title="Nothing assigned to you"
          >
            <CreateTaskLink newTask={NEW_TASK} />
            <div className="flex max-w-lg flex-wrap justify-center gap-2">
              {workspaces?.slice(0, BOARDS_SHOWN).map((workspace) => (
                <Link
                  className={buttonVariants({ size: "sm", variant: "outline" })}
                  href={workspaceHome(workspace.slug)}
                  key={workspace.id}
                  title={`Open the board of ${workspace.name}`}
                >
                  <WorkspaceTile name={workspace.name} />
                  <span className="max-w-40 truncate">{workspace.name}</span>
                </Link>
              ))}
            </div>
          </NoTasks>
        )
      }
      filterOptions={filterOptions}
      list={list}
      newTask={NEW_TASK}
      onArchiveAll={(status, column, archived) => void list.archiveAll(status, column, archived, slugOf)}
      onPatch={(task, change) => void patch(task, change)}
      options={options}
      tasks={tasks}
    />
  );
}

/** Tasks need a workspace to be in. */
function NoWorkspace() {
  const [creating, setCreating] = useState(false);
  return (
    <NoTasks
      text="Tasks belong to a workspace. Create your first one, then plan its work here and on its board."
      title="No workspace yet"
    >
      <Button onClick={() => setCreating(true)} size="sm">
        <PlusIcon />
        Create workspace
      </Button>
      <Dialog onOpenChange={setCreating} open={creating}>
        {creating && (
          <CreateWorkspaceDialog onClose={() => setCreating(false)} onCreated={() => setCreating(false)} />
        )}
      </Dialog>
    </NoTasks>
  );
}
