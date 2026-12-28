import { useCallback, useMemo, useState } from "react";

import { tasksApi } from "@/lib/tasks/client";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaceMembers } from "../workspaces/use-workspace-members";
import { useTaskLabels } from "./hooks";
import type { FilterOptions } from "./task-filter-menu";
import { ManageLabelsDialog } from "./task-labels";
import type { TaskOptions } from "./task-options";
import { CreateTaskLink, NoTasks, TasksView } from "./tasks-view";
import { useTaskList } from "./use-task-list";

/** A workspace's board: everyone's tasks in it. */
export function TasksScreen() {
  const workspace = useWorkspaceSlug();
  const { user } = useCurrentUser();
  /** The workspace's members: who tasks are assigned to. */
  const { members } = useWorkspaceMembers();
  const labels = useTaskLabels();
  /** "Manage labels" is open. */
  const [managingLabels, setManagingLabels] = useState(false);
  const list = useTaskList(
    useCallback((options: { includeArchived: boolean }) => tasksApi.board(workspace, options), [workspace])
  );
  const { tasks, setTasks } = list;
  const newTask = { board: workspace };

  const options: TaskOptions = {
    currentUser: user,
    labelsById: labels.byId,
    labels: () => ({ list: labels.labels }),
    members: () => ({ list: members }),
    onManageLabels: () => setManagingLabels(true),
  };
  const filterOptions = useCallback(
    (): FilterOptions => ({ members, labels: labels.labels && [{ labels: labels.labels }] }),
    [members, labels.labels]
  );

  /** How many of the loaded tasks have each label, for "Manage labels". */
  const labelUsage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks ?? []) {
      for (const id of task.labelIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [tasks]);

  /** A deleted label came off every task on the server; take it off the ones shown. */
  const labelDeleted = useCallback(
    (labelId: string) => {
      setTasks(
        (prev) =>
          prev?.map((task) =>
            task.labelIds.includes(labelId)
              ? { ...task, labelIds: task.labelIds.filter((id) => id !== labelId) }
              : task
          ) ?? null
      );
    },
    [setTasks]
  );

  return (
    <TasksView
      empty={
        <NoTasks
          onShowArchived={list.showArchived ? null : () => list.setShowArchived(true)}
          text="Track the work for this workspace: plan it in the backlog, assign it to the people who own it, let their agents work on it and follow it through review to done."
          title="No tasks yet"
        >
          <CreateTaskLink newTask={newTask} />
        </NoTasks>
      }
      filterOptions={filterOptions}
      list={list}
      newTask={newTask}
      onArchiveAll={(status, column, archived) =>
        void list.archiveAll(status, column, archived, () => workspace)
      }
      onCreate={(status, title) => list.createTask(workspace, status, title)}
      onPatch={(task, patch) => void list.patchTask(task, patch)}
      options={options}
      tasks={tasks}
    >
      <ManageLabelsDialog
        labels={labels}
        onDeleted={labelDeleted}
        onOpenChange={setManagingLabels}
        open={managingLabels}
        usage={labelUsage}
      />
    </TasksView>
  );
}
