import { useCallback, useEffect, useRef, useState } from "react";

import { TASK_CHANGE, tasksApi } from "@/lib/tasks/client";
import { usePreference } from "@/lib/use-preference";
import type { TaskSession, TaskStatus, UpdateTaskRequest } from "@apex/protocol/tasks";

import { type ListedTask, messageOf, withTaskPatch } from "./task-meta";
import { TASK_SESSION_META } from "./task-session-meta";

export const TOGGLE = ["hide", "show"] as const;

/** How often the list is read again while a manager works on one of its tasks. */
const LIVE_REFRESH_MS = 5_000;

/** How long a notice stays; longer when it has a link to follow. */
const NOTICE_MS = 4_000;
const LINK_NOTICE_MS = 10_000;

/** What a change did, dismissed after a moment. */
export type TaskNotice = {
  text: string;
  /** A task that left the list, to open it. */
  task?: ListedTask;
};

export type TaskListData = { tasks: ListedTask[]; sessions?: Record<string, TaskSession> };

const taskCount = (count: number) => `${count} ${count === 1 ? "task" : "tasks"}`;

/**
 * The tasks a board or list shows, and changing them: shown right away, then
 * reconciled with the server. `load` must be stable; another one is another
 * list.
 */
export function useTaskList(load: (options: { includeArchived: boolean }) => Promise<TaskListData>) {
  const [tasks, setTasks] = useState<ListedTask[] | null>(null);
  /** Sessions of the tasks a manager works on, by task id (docs/task-sessions.md). */
  const [sessions, setSessions] = useState<Record<string, TaskSession>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<TaskNotice | null>(null);
  /** The column whose tasks a bulk archive or restore is working on. */
  const [archiving, setArchiving] = useState<TaskStatus | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [showArchived, setShowArchived] = usePreference("apex.tasks.archived", "hide", TOGGLE);
  /** Changes on their way, how many there were, and whether the list must be read after them. */
  const writes = useRef({ pending: 0, count: 0, reload: false });

  // Runs again whenever the page is shown, so changes made on a task's page
  // show up when coming back to the board. Archived tasks are only read when
  // they are shown, so a board full of old work doesn't pay for them.
  useEffect(() => {
    let cancelled = false;
    const { pending, count } = writes.current;
    load({ includeArchived: showArchived === "show" }).then(
      (data) => {
        if (cancelled) return;
        const now = writes.current;
        if (pending || now.count !== count) {
          // It may be from before a change made meanwhile, and would undo it here.
          if (now.pending) now.reload = true;
          else setReloadKey((key) => key + 1);
          return;
        }
        setTasks(data.tasks);
        setSessions(data.sessions ?? {});
        setLoadError(null);
      },
      (err) => {
        if (!cancelled) setLoadError(messageOf(err, "Could not load tasks."));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [load, reloadKey, showArchived]);

  useEffect(() => {
    const read = () => setReloadKey((key) => key + 1);
    window.addEventListener(TASK_CHANGE, read);
    return () => window.removeEventListener(TASK_CHANGE, read);
  }, []);

  // The cards say what the managers do.
  const live = Object.values(sessions).some((session) => TASK_SESSION_META[session.state].active);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      if (!document.hidden) setReloadKey((key) => key + 1);
    }, LIVE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [live]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), notice.task ? LINK_NOTICE_MS : NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const reload = useCallback(() => {
    setError(null);
    setLoadError(null);
    setReloadKey((k) => k + 1);
  }, []);

  const write = useCallback(async (change: () => Promise<void>) => {
    const state = writes.current;
    state.pending++;
    state.count++;
    try {
      await change();
    } finally {
      state.pending--;
      if (state.reload && !state.pending) {
        state.reload = false;
        setReloadKey((key) => key + 1);
      }
    }
  }, []);

  /**
   * Apply `patch` right away, then reconcile with the server (or roll back).
   * Resolves to the task as saved, or `null`.
   */
  const patchTask = useCallback(
    async (task: ListedTask, patch: UpdateTaskRequest): Promise<ListedTask | null> => {
      let saved: ListedTask | null = null;
      setTasks((prev) => prev?.map((t) => (t.id === task.id ? withTaskPatch(t, patch) : t)) ?? null);
      setError(null);
      await write(async () => {
        try {
          const { task: updated } = await tasksApi.update(task.id, patch);
          saved = { ...task, ...updated };
          setTasks((prev) => prev?.map((t) => (t.id === updated.id ? { ...t, ...updated } : t)) ?? null);
        } catch (err) {
          setTasks((prev) => prev?.map((t) => (t.id === task.id ? task : t)) ?? null);
          setError(messageOf(err, "Could not update the task."));
        }
      });
      return saved;
    },
    [write]
  );

  const createTask = useCallback(
    (workspace: string, status: TaskStatus, title: string) =>
      write(async () => {
        const { task } = await tasksApi.create(workspace, { title, status });
        setTasks((prev) => [...(prev ?? []), task]);
      }),
    [write]
  );

  /**
   * Archive (or restore) every task a column shows. The board sends the ids it
   * displays, so active filters are respected; a bulk archive keeps nothing
   * else about the tasks from changing (see `setTasksArchived`). Each
   * workspace (`slugOf`) is a request of its own, and may fail on its own.
   */
  const archiveAll = async (
    status: TaskStatus,
    column: ListedTask[],
    archived: boolean,
    slugOf: (task: ListedTask) => string
  ) => {
    if (!column.length || archiving) return;
    setArchiving(status);
    setError(null);
    const parts = Map.groupBy(column, slugOf);
    await write(async () => {
      const results = await Promise.all(
        [...parts].map(([workspace, part]) =>
          tasksApi.archiveMany(workspace, { ids: part.map((task) => task.id), archived }).then(
            ({ count }) => ({ count, failed: null }),
            (err: unknown) => ({ count: 0, failed: { name: part[0].workspace?.name, err } })
          )
        )
      );
      const count = results.reduce((sum, result) => sum + result.count, 0);
      const failed = results.flatMap((result) => result.failed ?? []);
      const done = `${archived ? "Archived" : "Restored"} ${taskCount(count)}`;
      if (!failed.length) {
        if (count) setNotice({ text: `${done}.` });
        return;
      }
      const where = failed.flatMap(({ name }) => name ?? []).join(", ");
      const why = messageOf(failed[0].err, "The request failed.");
      if (count) setError(`${done}, but not those in ${where}: ${why}`);
      else if (where) {
        setError(`Could not ${archived ? "archive" : "restore"} the tasks in ${where}: ${why}`);
      } else setError(why);
    });
    setReloadKey((key) => key + 1);
    setArchiving(null);
  };

  return {
    tasks,
    setTasks,
    sessions,
    loadError,
    error,
    setError,
    notice,
    setNotice,
    archiving,
    showArchived: showArchived === "show",
    setShowArchived: useCallback(
      (show: boolean) => setShowArchived(show ? "show" : "hide"),
      [setShowArchived]
    ),
    reload,
    patchTask,
    createTask,
    archiveAll,
  };
}

export type TaskList = ReturnType<typeof useTaskList>;
