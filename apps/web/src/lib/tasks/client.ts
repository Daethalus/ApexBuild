// Browser-side client for the workspace's tasks: `/api/workspaces/{slug}/tasks`.
import { request } from "@/lib/api-client";
import { workspaceApi } from "@/lib/workspaces/links";
import type {
  ArchiveTasksRequest,
  ArchiveTasksResponse,
  CreateTaskLabelRequest,
  CreateTaskRequest,
  CreateTaskResponse,
  DeleteTaskLabelResponse,
  StartTaskSessionRequest,
  StartTaskSessionResponse,
  TaskActivity,
  TaskDetailResponse,
  TaskLabel,
  TaskLabelsResponse,
  TasksResponse,
  UpdateTaskLabelRequest,
  UpdateTaskRequest,
  UpdateTaskResponse,
} from "@apex/protocol/tasks";

const labelUrl = (workspace: string, id: string) =>
  workspaceApi(workspace, `/tasks/labels/${encodeURIComponent(id)}`);

const taskUrl = (workspace: string, id: string) =>
  workspaceApi(workspace, `/tasks/${encodeURIComponent(id)}`);

export const tasksApi = {
  list: (workspace: string) =>
    request<TasksResponse>(workspaceApi(workspace, "/tasks")).then((r) => r.tasks),

  /** The tasks with the sessions of those a manager works on, for the board. */
  board: (workspace: string, options: { includeArchived?: boolean } = {}) =>
    request<TasksResponse>(
      workspaceApi(workspace, `/tasks${options.includeArchived ? "?archived=include" : ""}`)
    ),

  get: (workspace: string, id: string) => request<TaskDetailResponse>(taskUrl(workspace, id)),

  /** Create a task; with `startSession`, assigning yourself starts your manager (`start`). */
  create: (workspace: string, body: CreateTaskRequest) =>
    request<CreateTaskResponse>(workspaceApi(workspace, "/tasks"), {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /** Change a task; with `startSession`, assigning yourself starts your manager (`start`). */
  update: (workspace: string, id: string, body: UpdateTaskRequest) =>
    request<UpdateTaskResponse>(taskUrl(workspace, id), {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  /** Start a manager on the task, in the task's session (docs/task-sessions.md). */
  startSession: (workspace: string, id: string, body: StartTaskSessionRequest = {}) =>
    request<StartTaskSessionResponse>(`${taskUrl(workspace, id)}/session`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  remove: (workspace: string, id: string) =>
    request<void>(taskUrl(workspace, id), { method: "DELETE" }),

  /** Archive (or restore) many tasks at once, e.g. a whole board column. */
  archiveMany: (workspace: string, body: ArchiveTasksRequest) =>
    request<ArchiveTasksResponse>(workspaceApi(workspace, "/tasks/archive"), {
      method: "POST",
      body: JSON.stringify(body),
    }),

  comment: (workspace: string, id: string, body: string) =>
    request<{ comment: TaskActivity }>(`${taskUrl(workspace, id)}/comments`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }).then((r) => r.comment),

  removeComment: (workspace: string, id: string, commentId: string) =>
    request<void>(`${taskUrl(workspace, id)}/comments/${encodeURIComponent(commentId)}`, {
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
