// Browser-side client for tasks. The board, its labels and new tasks are a
// workspace's (`/api/workspaces/{slug}/tasks`); one task is found by its id
// alone, and the user's own come from every workspace (`/api/tasks`,
// docs/architecture.md §11.4).
import { request } from "@/lib/api-client";
import { workspaceApi } from "@/lib/workspaces/links";
import type {
  AccountTaskDetailResponse,
  AccountTasksResponse,
  ArchiveTasksRequest,
  ArchiveTasksResponse,
  CreateTaskLabelRequest,
  CreateTaskRequest,
  CreateTaskResponse,
  DeleteTaskLabelResponse,
  StartTaskSessionRequest,
  StartTaskSessionResponse,
  TaskActivity,
  TaskLabel,
  TaskLabelsResponse,
  TasksResponse,
  UpdateTaskLabelRequest,
  UpdateTaskRequest,
  UpdateTaskResponse,
} from "@apex/protocol/tasks";

const labelUrl = (workspace: string, id: string) =>
  workspaceApi(workspace, `/tasks/labels/${encodeURIComponent(id)}`);

/** Dispatched on `window` when a change made on a task's page is saved after the user left it. */
export const TASK_CHANGE = "apex-task-change";

const taskUrl = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;

export const tasksApi = {
  /** The tasks assigned to the user in every workspace, with their labels and sessions. */
  mine: (options: { includeArchived?: boolean } = {}) =>
    request<AccountTasksResponse>(`/api/tasks${options.includeArchived ? "?archived=include" : ""}`),

  /** The tasks with the sessions of those a manager works on, for the board. */
  board: (workspace: string, options: { includeArchived?: boolean } = {}) =>
    request<TasksResponse>(
      workspaceApi(workspace, `/tasks${options.includeArchived ? "?archived=include" : ""}`)
    ),

  get: (id: string) => request<AccountTaskDetailResponse>(taskUrl(id)),

  /** Create a task; with `startSession`, assigning yourself starts your manager (`start`). */
  create: (workspace: string, body: CreateTaskRequest) =>
    request<CreateTaskResponse>(workspaceApi(workspace, "/tasks"), {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /** Change a task; with `startSession`, assigning yourself starts your manager (`start`). */
  update: (id: string, body: UpdateTaskRequest) =>
    request<UpdateTaskResponse>(taskUrl(id), {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  /** Start a manager on the task, in the task's session (docs/task-sessions.md). */
  startSession: (id: string, body: StartTaskSessionRequest = {}) =>
    request<StartTaskSessionResponse>(`${taskUrl(id)}/session`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  remove: (id: string) =>
    request<void>(taskUrl(id), { method: "DELETE" }),

  /** Archive (or restore) many tasks at once, e.g. a whole board column. */
  archiveMany: (workspace: string, body: ArchiveTasksRequest) =>
    request<ArchiveTasksResponse>(workspaceApi(workspace, "/tasks/archive"), {
      method: "POST",
      body: JSON.stringify(body),
    }),

  comment: (id: string, body: string) =>
    request<{ comment: TaskActivity }>(`${taskUrl(id)}/comments`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }).then((r) => r.comment),

  removeComment: (id: string, commentId: string) =>
    request<void>(`${taskUrl(id)}/comments/${encodeURIComponent(commentId)}`, {
      method: "DELETE",
    }),

  /** The workspace's labels, by name (docs/task-labels.md). */
  labels: (workspace: string) =>
    request<TaskLabelsResponse>(workspaceApi(workspace, "/tasks/labels")).then((r) => r.labels),

  createLabel: (workspace: string, body: CreateTaskLabelRequest) =>
    request<{ label: TaskLabel }>(workspaceApi(workspace, "/tasks/labels"), {
      method: "POST",
      body: JSON.stringify(body),
    }).then((r) => r.label),

  updateLabel: (workspace: string, id: string, body: UpdateTaskLabelRequest) =>
    request<{ label: TaskLabel }>(labelUrl(workspace, id), {
      method: "PATCH",
      body: JSON.stringify(body),
    }).then((r) => r.label),

  /** Delete a label; it comes off every task. Resolves to how many tasks had it. */
  removeLabel: (workspace: string, id: string) =>
    request<DeleteTaskLabelResponse>(labelUrl(workspace, id), { method: "DELETE" }).then(
      (r) => r.tasks
    ),
};
