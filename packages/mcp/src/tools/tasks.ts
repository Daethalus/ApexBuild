// Task board tools: the workspace's shared tasks, their status, priority,
// assignee, labels and activity log (comments included). Labels are passed
// and shown by name.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  TASK_LABEL_COLORS,
  TASK_LIMITS,
  type Task,
  type TaskActivity,
  type TaskLabel,
  type TaskSession,
  type TaskSessionStart,
} from "@apex/protocol/tasks";
import { z } from "zod";

import { ApexInputError } from "../client.ts";
import {
  TASK_PRIORITIES,
  TASK_STATUSES,
  type TaskPriority,
  type TaskStatus,
} from "../types.ts";
import {
  ok,
  resolveLabels,
  resolveMember,
  resolveTask,
  runTool,
  type ToolContext,
  when,
  clip,
} from "./common.ts";

const WORKSPACE_ARG = "Workspace slug or id. Defaults to APEX_WORKSPACE, or your only workspace.";

const status = z.enum(TASK_STATUSES);
const priority = z.enum(TASK_PRIORITIES);

const taskRef = z
  .string()
  .describe("The task's id, or the number the app shows: `12` or `#12`.");

/** The workspace's label names by id, for `taskLine`. */
type LabelNames = Map<string, string>;

const labelNamesOf = (labels: TaskLabel[]): LabelNames =>
  new Map(labels.map((label) => [label.id, label.name]));

function taskLine(task: Task, labels: LabelNames, assignee?: string): string {
  const names = (task.labelIds ?? []).flatMap((id) => labels.get(id) ?? []);
  return `#${task.number} [${task.status}] (${task.priority}) ${task.title} — id ${task.id}${
    assignee ? ` · ${assignee}` : task.assigneeId ? ` · assigned (${task.assigneeId})` : " · unassigned"
  }${names.length ? ` · labels: ${names.join(", ")}` : ""} · updated ${when(task.updatedAt)}${
    task.archivedAt ? " · archived" : ""
  }`;
}

/** A label as `list_task_labels` shows it. */
const labelLine = (label: TaskLabel) =>
  `${label.name} (${label.color}) — id ${label.id}${label.description ? ` · ${label.description}` : ""}`;

const actor = (activity: TaskActivity): string =>
  activity.actor.kind === "user"
    ? "you"
    : `${activity.actor.agent.name} (agent)`;

function activityLine(activity: TaskActivity): string {
  const at = when(activity.createdAt);
  switch (activity.kind) {
    case "created":
      return `${at} · ${actor(activity)} created it`;
    case "comment":
      return `${at} · ${actor(activity)} commented: ${activity.body}`;
    case "status":
      return `${at} · ${actor(activity)} changed status ${activity.from} → ${activity.to}`;
    case "priority":
      return `${at} · ${actor(activity)} changed priority ${activity.from} → ${activity.to}`;
    case "assignee":
      return `${at} · ${actor(activity)} changed assignee ${
        activity.from?.name ?? "unassigned"
      } → ${activity.to?.name ?? "unassigned"}`;
    case "labels": {
      const names = (list: { name: string }[]) => list.map((label) => label.name).join(", ");
      const parts = [
        ...(activity.added.length ? [`added ${names(activity.added)}`] : []),
        ...(activity.removed.length ? [`removed ${names(activity.removed)}`] : []),
      ];
      return `${at} · ${actor(activity)} ${parts.join(" and ")} (labels)`;
    }
    case "title":
      return `${at} · ${actor(activity)} renamed it: "${activity.from}" → "${activity.to}"`;
    case "subagent":
      return `${at} · ${actor(activity)} delegated to ${activity.agent.name} [${activity.status}]`;
    case "session":
      return `${at} · ${activity.agent.name} (manager) started working on it, in session ${activity.sessionId}`;
    default:
      return `${at} · ${actor(activity)} changed it`;
  }
}

/** The task's manager, for get_task. */
function sessionLine(session: TaskSession): string {
  return `Manager: ${session.state}${session.error ? ` (${session.error})` : ""} · conversation: session ${session.id} (get_session reads it, send_message writes in it)`;
}

/** What assigning a manager started, for create_task and update_task. */
function startLine(start: TaskSessionStart | undefined): string[] {
  if (!start) return [];
  switch (start.status) {
    case "started":
      return ["", `The manager started working on it in session ${start.session.id}.`];
    case "busy":
      return ["", `Not started: ${start.message} (session ${start.session.id})`];
    case "failed":
      return ["", `Assigned, but the manager didn't start: ${start.message}`];
  }
}

const LABELS_ARG =
  "Label names (or ids) of the workspace's labels; list_task_labels shows them and create_task_label adds one.";

const ASSIGNEE_ARG =
  "A member of the workspace, by email, name or user id, or `me`. Tasks are assigned to people, not agents: only the assignee can start a manager on the task, and it runs with the assignee's model secrets.";

const START_SESSION_ARG =
  "When you assign the task to yourself, true also starts your default manager on it, in a conversation that belongs to the task (default false). Assigning someone else never starts anything.";

export function registerTaskTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_tasks",
    {
      title: "List tasks",
      description:
        "List the workspace's tasks by number, with status, priority, assignee and labels. Filter by status, priority, assignee (a member's email, name or id, or `me`) or label. Archived tasks are left out unless `archived` is true.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        status: status.optional().describe("Only tasks in this status."),
        priority: priority.optional().describe("Only tasks with this priority."),
        assignee: z
          .string()
          .optional()
          .describe(
            "Only tasks assigned to this member (email, name or id, or `me`), or `none` for unassigned."
          ),
        label: z
          .string()
          .optional()
          .describe("Only tasks with this label (name or id), or `none` for tasks without labels."),
        archived: z
          .boolean()
          .optional()
          .describe("List the archived tasks instead of the board (default false)."),
        limit: z.number().int().min(1).max(500).optional().describe("Most tasks to list (default 100)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const [all, labels, members] = await Promise.all([
          ctx.client.tasks(workspace, { archived: args.archived ? "only" : "exclude" }),
          ctx.client.taskLabels(workspace),
          ctx.client.members(workspace).catch(() => []),
        ]);
        const memberNames = new Map(members.map((member) => [member.userId, member.name]));
        let tasks = all;
        if (args.status) tasks = tasks.filter((task) => task.status === args.status);
        if (args.priority) tasks = tasks.filter((task) => task.priority === args.priority);
        if (args.assignee) {
          const assignee = args.assignee.trim();
          if (assignee.toLowerCase() === "none") {
            tasks = tasks.filter((task) => !task.assigneeId);
          } else {
            const member = await resolveMember(ctx.client, workspace, assignee);
            tasks = tasks.filter((task) => task.assigneeId === member.id);
          }
        }
        if (args.label) {
          if (args.label.trim().toLowerCase() === "none") {
            tasks = tasks.filter((task) => !task.labelIds?.length);
          } else {
            const [label] = await resolveLabels(ctx.client, workspace, [args.label]);
            tasks = tasks.filter((task) => task.labelIds?.includes(label.id));
          }
        }
        const names = labelNamesOf(labels);
        const limit = args.limit ?? 100;
        const shown = tasks.slice(0, limit);
        if (!tasks.length) return ok(`No tasks match in ${workspace}.`);
        return ok(
          [
            `Tasks in ${workspace}: ${tasks.length}${tasks.length > shown.length ? ` (showing ${shown.length})` : ""}`,
            ...shown.map((task) =>
              taskLine(task, names, task.assigneeId ? memberNames.get(task.assigneeId) : undefined)
            ),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "get_task",
    {
      title: "Read a task",
      description:
        "Read one task with its description and activity log: status and priority changes, delegation and comments.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        task: taskRef,
        include_activity: z
          .boolean()
          .optional()
          .describe("Include the activity log (default true)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const resolved = await resolveTask(ctx.client, workspace, args.task);
        const [detail, labels, members] = await Promise.all([
          ctx.client.task(workspace, resolved.id),
          ctx.client.taskLabels(workspace),
          ctx.client.members(workspace).catch(() => []),
        ]);
        const includeActivity = args.include_activity ?? true;
        const assignee = members.find((member) => member.userId === detail.task.assigneeId);
        return ok(
          [
            taskLine(detail.task, labelNamesOf(labels), assignee?.name),
            `Created ${when(detail.task.createdAt)}${
              detail.task.completedAt ? ` · completed ${when(detail.task.completedAt)}` : ""
            }`,
            "",
            ...(detail.session ? [sessionLine(detail.session)] : []),
            "",
            detail.task.description || "(no description)",
            ...(includeActivity
              ? [
                  "",
                  `Activity (${detail.activity.length}), oldest first:`,
                  ...detail.activity.map((entry) => `- ${activityLine(entry)}`),
                ]
              : []),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "create_task",
    {
      title: "Create a task",
      description:
        "Create a task on the workspace's board. Defaults: status backlog, priority none, unassigned, no labels. Assign it to a member (`me` for yourself); with start_session your own default manager starts on it.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        title: z.string().min(1).max(200).describe("The task's title."),
        description: z.string().max(10_000).optional().describe("Markdown description."),
        status: status.optional().describe("Initial status (default backlog)."),
        priority: priority.optional().describe("Priority (default none)."),
        assignee: z
          .string()
          .optional()
          .describe(`${ASSIGNEE_ARG} Omit for unassigned.`),
        labels: z.array(z.string()).max(TASK_LIMITS.labelsPerTask).optional().describe(LABELS_ARG),
        start_session: z.boolean().optional().describe(START_SESSION_ARG),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const assigneeId = args.assignee
          ? (await resolveMember(ctx.client, workspace, args.assignee)).id
          : undefined;
        const labelIds = args.labels?.length
          ? (await resolveLabels(ctx.client, workspace, args.labels)).map((label) => label.id)
          : undefined;
        const { task, start } = await ctx.client.createTask(workspace, {
          title: args.title,
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.status ? { status: args.status as TaskStatus } : {}),
          ...(args.priority ? { priority: args.priority as TaskPriority } : {}),
          ...(assigneeId ? { assigneeId } : {}),
          ...(labelIds ? { labelIds } : {}),
          ...(args.start_session !== undefined ? { startSession: args.start_session } : {}),
        });
        const names = labelNamesOf(await ctx.client.taskLabels(workspace));
        return ok([`Created ${taskLine(task, names)}`, ...startLine(start)].join("\n"));
      })
  );

  server.registerTool(
    "update_task",
    {
      title: "Update a task",
      description:
        "Change a task's title, description, status, priority, assignee or labels, or archive it. Send only what changes; use assignee: null to unassign. `labels` replaces the task's labels ([] takes them all off); `add_labels` and `remove_labels` change some and keep the rest. The assignee is a member; assigning yourself with start_session starts your default manager on it.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        task: taskRef,
        title: z.string().min(1).max(200).optional(),
        description: z.string().max(10_000).optional(),
        status: status.optional(),
        priority: priority.optional(),
        assignee: z
          .string()
          .nullable()
          .optional()
          .describe(`${ASSIGNEE_ARG} null unassigns.`),
        labels: z
          .array(z.string())
          .max(TASK_LIMITS.labelsPerTask)
          .optional()
          .describe(`The task's labels from now on. ${LABELS_ARG}`),
        add_labels: z.array(z.string()).max(TASK_LIMITS.labelsPerTask).optional().describe("Labels to put on the task."),
        remove_labels: z
          .array(z.string())
          .max(TASK_LIMITS.labelsPerTask)
          .optional()
          .describe("Labels to take off the task."),
        archived: z
          .boolean()
          .optional()
          .describe("true archives the task (it leaves the board; nothing is deleted), false restores it."),
        start_session: z.boolean().optional().describe(START_SESSION_ARG),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const resolved = await resolveTask(ctx.client, workspace, args.task);
        const patch: {
          title?: string;
          description?: string;
          status?: TaskStatus;
          priority?: TaskPriority;
          assigneeId?: string | null;
          labelIds?: string[];
          addLabelIds?: string[];
          removeLabelIds?: string[];
          archived?: boolean;
        } = {};
        if (args.title !== undefined) patch.title = args.title;
        if (args.description !== undefined) patch.description = args.description;
        if (args.status !== undefined) patch.status = args.status as TaskStatus;
        if (args.priority !== undefined) patch.priority = args.priority as TaskPriority;
        if (args.archived !== undefined) patch.archived = args.archived;
        if (args.assignee !== undefined) {
          patch.assigneeId = args.assignee
            ? (await resolveMember(ctx.client, workspace, args.assignee)).id
            : null;
        }
        const labelIds = async (refs: string[]) =>
          refs.length
            ? (await resolveLabels(ctx.client, workspace, refs)).map((label) => label.id)
            : [];
        if (args.labels !== undefined) patch.labelIds = await labelIds(args.labels);
        if (args.add_labels?.length) patch.addLabelIds = await labelIds(args.add_labels);
        if (args.remove_labels?.length) patch.removeLabelIds = await labelIds(args.remove_labels);
        // `start_session` alone changes nothing.
        if (!Object.keys(patch).length) {
          throw new ApexInputError(
            "Nothing to change. Pass at least one of title, description, status, priority, assignee, labels, add_labels, remove_labels or archived."
          );
        }
        const result = await ctx.client.updateTask(workspace, resolved.id, {
          ...patch,
          ...(args.start_session !== undefined ? { startSession: args.start_session } : {}),
        });
        const names = labelNamesOf(await ctx.client.taskLabels(workspace));
        return ok(
          [
            `Updated ${taskLine(result.task, names)}`,
            ...(result.activity.length
              ? ["", "Changes:", ...result.activity.map((entry) => `- ${activityLine(entry)}`)]
              : []),
            ...startLine(result.start),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "comment_on_task",
    {
      title: "Comment on a task",
      description: "Add a comment to a task's activity log. The agents watching the board can read it.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        task: taskRef,
        body: z.string().min(1).max(10_000).describe("The comment; markdown is fine."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const resolved = await resolveTask(ctx.client, workspace, args.task);
        const comment = await ctx.client.commentOnTask(workspace, resolved.id, args.body);
        return ok(
          `Commented on #${resolved.number} at ${when(comment.createdAt)}: ${clip(args.body, 500)}`
        );
      })
  );

  server.registerTool(
    "list_task_labels",
    {
      title: "List task labels",
      description:
        "List the workspace's task labels by name, with color, id and what each means. Tasks are given labels by name with create_task and update_task.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const labels = await ctx.client.taskLabels(workspace);
        if (!labels.length) return ok(`No task labels in ${workspace} yet. create_task_label adds one.`);
        return ok(
          [`Task labels in ${workspace}: ${labels.length}`, ...labels.map((label) => `- ${labelLine(label)}`)].join(
            "\n"
          )
        );
      })
  );

  server.registerTool(
    "create_task_label",
    {
      title: "Create a task label",
      description:
        "Add a label to the workspace's set, for tasks to be given. Names are unique in a workspace, ignoring case: reuse a label that exists (list_task_labels) rather than adding a near-duplicate.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        name: z.string().min(1).max(TASK_LIMITS.labelName).describe("The label's name, e.g. bug."),
        color: z.enum(TASK_LABEL_COLORS).optional().describe("Its color (default gray)."),
        description: z
          .string()
          .max(TASK_LIMITS.labelDescription)
          .optional()
          .describe("What the label means, for the people and agents choosing it."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const label = await ctx.client.createTaskLabel(workspace, {
          name: args.name,
          ...(args.color ? { color: args.color } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
        });
        return ok(`Created label ${labelLine(label)}`);
      })
  );

  server.registerTool(
    "delete_task",
    {
      title: "Delete a task",
      description: "Delete a task and its activity for good. This can't be undone.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        task: taskRef,
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const resolved = await resolveTask(ctx.client, workspace, args.task);
        await ctx.client.deleteTask(workspace, resolved.id);
        return ok(`Deleted task #${resolved.number} "${resolved.title}".`);
      })
  );
}
