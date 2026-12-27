// Task tools: the tasks board as platform tools. The workspace and actor come
// from the calling run. Worker-role runs can read the board and maintain the
// one task they were assigned; managers can read and update any task. Neither
// role creates tasks (people and directors do); labels are named, not referred
// to by id: agents see and pass the workspace's label names. Assignees are members, named by id, email or name:
// agents never own tasks.
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Task, TaskLabel, TaskPriority, TaskStatus } from "@apex/protocol/tasks";

import { tasks, users, workspaceMembers } from "../db/schema.ts";
import {
  addCommentInTx,
  getTask as getTaskDetail,
  listTaskLabels,
  resolveAssigneeRef,
  resolveLabelRefs,
  resolveTaskRef,
  toTask,
  updateTaskInTx,
} from "../tasks-store.ts";
import { ToolError, type ToolContext } from "./types.ts";
import { ilike, jsonIncludes, type Tx } from "../db/index.ts";

type Names = Map<string, string>;

type ListTasksInput = {
  status?: TaskStatus[];
  assignee?: string;
  /** A label's name (or id): only tasks that have it. */
  label?: string;
  query?: string;
  limit?: number;
};

type GetTaskInput = { task: number | string };

type UpdateTaskInput = {
  task: number | string;
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  /** A member's id, email or name, or "none" to unassign. */
  assignee?: string;
  /** Label names: replace the task's labels; [] takes them all off. */
  labels?: string[];
  add_labels?: string[];
  remove_labels?: string[];
};

type CommentOnTaskInput = { task: number | string; body: string };

/** The workspace's members by user id, named as tasks show assignees. */
async function memberNames(tx: Tx, workspaceId: string): Promise<Names> {
  const rows = await tx
    .select({ id: users.id, name: users.name, email: users.email })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(eq(workspaceMembers.workspaceId, workspaceId));
  return new Map(rows.map((r) => [r.id, r.name.trim() || r.email.split("@")[0] || r.email]));
}

/** The workspace's labels by id, for the names tool output shows. */
async function labelNames(tx: Tx, workspaceId: string): Promise<Names> {
  const labels = await listTaskLabels(workspaceId, tx);
  return new Map(labels.map((label) => [label.id, label.name]));
}

/** A task as the tool output shows it: a link, a key, an assignee and label names. */
function platformTask(
  ctx: ToolContext,
  task: Task,
  names: Names,
  labels: Names,
  withDescription = false
) {
  return {
    number: task.number,
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    assignee: task.assigneeId ? (names.get(task.assigneeId) ?? null) : null,
    labels: task.labelIds.flatMap((id) => labels.get(id) ?? []),
    url: `/${ctx.workspaceSlug}/tasks/${task.id}`,
    ...(withDescription && { description: task.description }),
  };
}

/** A label as `list_tasks` shows the workspace's set: its name, and what it means if said. */
const platformLabel = (label: TaskLabel) =>
  label.description ? { name: label.name, description: label.description } : { name: label.name };

/** The ids of the labels `refs` name; a `ToolError` naming the workspace's labels if one doesn't exist. */
async function labelIdsOf(tx: Tx, refs: string[] | undefined, workspaceId: string) {
  if (refs === undefined) return undefined;
  return (await resolveLabelRefs(tx, refs, workspaceId)).map((label) => label.id);
}

const json = (value: unknown) => JSON.stringify(value);

/** The assignee value that means "nobody". */
const isNone = (value: string) => value.trim().toLowerCase() === "none";

/** `value` matched literally by LIKE/ILIKE (backslash is Postgres's default escape). */
const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

/** Reject a subagent touching a task other than its own assignment. */
function ownTask(ctx: ToolContext, taskId: string) {
  if (ctx.role !== "worker") return;
  if (!ctx.subagent || ctx.subagent.taskId !== taskId) {
    throw new ToolError("Subagents can only work on the task they were assigned.");
  }
}

export const taskTools = {
  async listTasks(ctx: ToolContext, input: ListTasksInput, tx: Tx) {
    // Archived tasks are hidden from the board, so an agent's listing leaves
    // them out too: they aren't work anyone is tracking right now.
    const filters = [eq(tasks.workspaceId, ctx.workspaceId), isNull(tasks.archivedAt)];
    if (input.status?.length) filters.push(inArray(tasks.status, input.status));
    if (input.query?.trim()) filters.push(ilike(tasks.title, `%${escapeLike(input.query.trim())}%`));
    if (input.assignee !== undefined) {
      if (isNone(input.assignee)) {
        filters.push(isNull(tasks.assigneeUserId));
      } else {
        const member = await resolveAssigneeRef(tx, input.assignee, ctx.workspaceId);
        filters.push(eq(tasks.assigneeUserId, member!.id));
      }
    }
    const workspaceLabels = await listTaskLabels(ctx.workspaceId, tx);
    if (input.label !== undefined) {
      const [label] = await resolveLabelRefs(tx, [input.label], ctx.workspaceId);
      filters.push(jsonIncludes(tasks.labelIds, label.id));
    }
    const where = and(...filters);
    const limit = input.limit ?? 50;
    const [rows, [count]] = await Promise.all([
      tx
        .select()
        .from(tasks)
        .where(where)
        .orderBy(desc(tasks.createdAt), desc(tasks.number))
        .limit(limit),
      tx.select({ total: sql<number>`count(*)` }).from(tasks).where(where),
    ]);
    // Read the keys through `toTask` so the shape stays the protocol's Task.
    const names = await memberNames(tx, ctx.workspaceId);
    const labels: Names = new Map(workspaceLabels.map((label) => [label.id, label.name]));
    return json({
      tasks: rows.map((row) => platformTask(ctx, toTask(row), names, labels)),
      total: count?.total ?? rows.length,
      // The labels tasks can be given (update_task) or filtered by.
      labels: workspaceLabels.map(platformLabel),
    });
  },

  async getTask(ctx: ToolContext, input: GetTaskInput, tx: Tx) {
    const row = await resolveTaskRef(tx, input.task, ctx.workspaceId);
    const detail = await getTaskDetail(row.id, ctx.workspaceId, 30, tx);
    if (!detail) throw new ToolError("Task not found.");
    const names = await memberNames(tx, ctx.workspaceId);
    return json({
      task: platformTask(ctx, detail.task, names, await labelNames(tx, ctx.workspaceId), true),
      activity: detail.activity,
    });
  },

  async updateTask(ctx: ToolContext, input: UpdateTaskInput, tx: Tx) {
    const row = await resolveTaskRef(tx, input.task, ctx.workspaceId);
    ownTask(ctx, row.id);
    if (ctx.role === "worker") {
      if (input.assignee !== undefined) {
        throw new ToolError("Subagents can't reassign tasks.");
      }
      if (input.status !== undefined && input.status !== "in_progress" && input.status !== "in_review") {
        throw new ToolError("Subagents can only move their task to in_progress or in_review.");
      }
    }

    const assignee =
      input.assignee === undefined
        ? undefined
        : isNone(input.assignee)
          ? null
          : await resolveAssigneeRef(tx, input.assignee, ctx.workspaceId);
    const [labelIds, addLabelIds, removeLabelIds] = [
      await labelIdsOf(tx, input.labels, ctx.workspaceId),
      await labelIdsOf(tx, input.add_labels, ctx.workspaceId),
      await labelIdsOf(tx, input.remove_labels, ctx.workspaceId),
    ];
    const result = await updateTaskInTx(
      tx,
      row.id,
      {
        title: input.title,
        description: input.description,
        status: input.status,
        priority: input.priority,
        ...(assignee !== undefined && { assigneeId: assignee?.id ?? null }),
        ...(labelIds && { labelIds }),
        ...(addLabelIds && { addLabelIds }),
        ...(removeLabelIds && { removeLabelIds }),
      },
      ctx.workspaceId,
      ctx.actor
    );
    if (!result) throw new ToolError("Task not found.");
    const names = await memberNames(tx, ctx.workspaceId);
    const changes = result.activity.map(describeChange);
    if (
      input.description !== undefined &&
      input.description.trim() !== row.description &&
      !changes.length
    ) {
      changes.push("description updated");
    }
    return json({
      task: platformTask(ctx, result.task, names, await labelNames(tx, ctx.workspaceId)),
      changes,
    });
  },

  async commentOnTask(ctx: ToolContext, input: CommentOnTaskInput, tx: Tx) {
    const row = await resolveTaskRef(tx, input.task, ctx.workspaceId);
    ownTask(ctx, row.id);
    const comment = await addCommentInTx(
      tx,
      row.id,
      { body: input.body },
      ctx.workspaceId,
      ctx.actor
    );
    if (!comment) throw new ToolError("Task not found.");
    return `Commented on #${row.number}.`;
  },
};

function describeChange(entry: { kind: string } & Record<string, unknown>): string {
  switch (entry.kind) {
    case "status":
      return `status → ${statusLabel(entry.to as TaskStatus)}`;
    case "priority":
      return `priority → ${statusLabel(entry.to as TaskPriority)}`;
    case "assignee":
      return `assignee → ${(entry.to as { name?: string } | null)?.name ?? "unassigned"}`;
    case "labels": {
      const names = (list: unknown) => (list as { name: string }[]).map((label) => label.name);
      const added = names(entry.added);
      const removed = names(entry.removed);
      return [
        ...(added.length ? [`labels + ${added.join(", ")}`] : []),
        ...(removed.length ? [`labels − ${removed.join(", ")}`] : []),
      ].join("; ");
    }
    case "title":
      return `title → “${entry.to as string}”`;
    default:
      return entry.kind;
  }
}

function statusLabel(value: string) {
  const text = value.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
