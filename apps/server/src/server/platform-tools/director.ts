// Director tools: the platform tools an account-level
// director may call. A director is not a superuser: it acts as the signed-in
// user, so every handler resolves the target workspace and checks the caller's
// real membership before touching data. Mutations require the same role the UI
// requires (workspace admin); reads never return another member's chat.
//
// The target workspace always comes from the tool input (a director works
// across workspaces); `ToolContext.workspaceId` is only the director session's
// optional anchor (empty when it has none) and is never trusted for access.
import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";

import type {
  AddOrganizationMemberInput,
  AddWorkspaceRepositoryInput,
  CommentOnWorkspaceTaskInput,
  CreateWorkspaceAgentInput,
  CreateWorkspaceInput,
  CreateWorkspaceTaskInput,
  DeleteWorkspaceAgentInput,
  DeleteWorkspaceRepositoryInput,
  DeleteWorkspaceTaskInput,
  GetPlatformOverviewInput,
  GetWorkspaceInput,
  GetWorkspaceTaskInput,
  ListEscalationsInput,
  ListOrganizationMembersInput,
  ListRunIssuesInput,
  ListWorkspaceTasksInput,
  ListWorkspacesInput,
  DeleteModelSecretInput,
  ListWorkspaceAgentsInput,
  ListWorkspaceMembersInput,
  ListWorkspaceRepositoriesInput,
  ListWorkspaceSessionsInput,
  NotifyUserInput,
  ReadSessionInput,
  RemoveOrganizationMemberInput,
  ResolveEscalationInput,
  RetrySessionRunInput,
  SearchOrganizationUsersInput,
  SendManagerMessageInput,
  StartManagerSessionInput,
  UpdateOrganizationMemberInput,
  UpdateWorkspaceAgentInput,
  UpdateWorkspaceInput,
  UpdateWorkspaceRepositoryInput,
  UpdateWorkspaceTaskInput,
} from "@apex/protocol/tools";
import {
  isTaskStatus,
  TASK_STATUSES,
  type Task,
  type TaskActivity,
  type TaskStatus,
} from "@apex/protocol/tasks";
import { isWorkspaceAdmin, type WorkspaceRole } from "@apex/protocol/workspaces";

import type { OrganizationMembership } from "../../lib/organizations/types.ts";
import { sessionHref, taskHref } from "../../lib/workspaces/links.ts";
import type { Workspace, WorkspaceMembership } from "../../lib/workspaces/types.ts";

import {
  AgentError,
  createAgent,
  deleteAgent,
  listAgents,
  managerForRun,
  updateAgent,
} from "../agents-store.ts";
import { ago, db, ilike, isUuid, jsonSomeIlike, type Tx } from "../db/index.ts";
import {
  escalations,
  inboxItems,
  messages,
  runIssues,
  runs,
  sessions,
  taskLabels,
  tasks,
  users,
} from "../db/schema.ts";
import {
  listEscalations as listVisibleEscalations,
  openEscalationCount,
  resolveEscalation as resolveVisibleEscalation,
} from "../escalations-store.ts";
import {
  createRepository,
  deleteRepository,
  GitStoreError,
  listRepositories,
  updateRepository,
} from "../git-store.ts";
import { createInboxItemInTx } from "../inbox-store.ts";
import {
  deleteUserModelSecret,
  listUserModelSecrets,
  ModelSecretsError,
} from "../model-secrets-store.ts";
import {
  addOrganizationMember,
  listOrganizationMembers,
  listOrganizations,
  OrganizationError,
  removeOrganizationMember,
  searchOrganizationUsers,
  updateOrganizationMemberRole,
} from "../organizations-store.ts";
import { tail, toRunIssue } from "../run-issues.ts";
import { countedFor } from "../session-access.ts";
import {
  createWorkspace,
  listWorkspaceMembers,
  listWorkspaces,
  resolveWorkspace,
  updateWorkspace,
  workspaceRole,
  WorkspaceError,
} from "../workspaces-store.ts";
import { sessionTools } from "./sessions.ts";
import { ToolError, type ToolContext } from "./types.ts";

const json = (value: unknown) => JSON.stringify(value);

const NOT_FOUND = "Workspace not found";
const NOT_ADMIN = "Only workspace admins can do that";

/** How much console output one run issue contributes to a result. */
const ISSUE_OUTPUT_CHARS = 1_200;
/** Longest excerpt of a notification body shown in the inbox list. */
const PREVIEW_CHARS = 200;
/** Tasks `list_workspace_tasks` returns when the caller names no limit. */
const TASK_LIST_LIMIT = 50;

export type Access = { workspace: Workspace; role: WorkspaceRole; admin: boolean };

/** The acting account. A director session is always owned by its user. */
export function actor(ctx: ToolContext): string {
  if (!ctx.userId) {
    throw new ToolError("This session has no account, so the director cannot act as its user.");
  }
  return ctx.userId;
}

/**
 * The workspace `ref` names (slug or id) and the caller's role in it. An
 * unknown workspace is a 404-like error; an existing one the caller cannot
 * open is 403-like. No handler may read the workspace's data before this.
 */
export async function accessTo(ctx: ToolContext, ref: string): Promise<Access> {
  const userId = actor(ctx);
  const workspace = await resolveWorkspace(ref.trim());
  // A workspace the caller cannot open looks like one that does not exist.
  if (!workspace) throw new ToolError(NOT_FOUND);
  const role = await workspaceRole(userId, workspace.id);
  if (!role) throw new ToolError(NOT_FOUND);
  return { workspace, role, admin: isWorkspaceAdmin(role) };
}

/** `accessTo`, and the caller must be a workspace admin. */
async function adminAccessTo(ctx: ToolContext, ref: string): Promise<Access> {
  const access = await accessTo(ctx, ref);
  if (!access.admin) throw new ToolError(NOT_ADMIN);
  return access;
}

/**
 * The organization `ref` names (id, or a name only one of them has) among the
 * user's own. One they aren't in looks like one that doesn't exist.
 */
async function organizationTo(ctx: ToolContext, ref: string): Promise<OrganizationMembership> {
  const list = await listOrganizations(actor(ctx));
  const value = ref.trim();
  const byId = list.find((organization) => organization.id === value);
  if (byId) return byId;
  const named = list.filter((organization) => same(organization.name, value));
  if (named.length === 1) return named[0];
  const choices = (named.length ? named : list).map(({ name, id }) => `${name} (${id})`).join(", ");
  throw new ToolError(
    named.length
      ? `Several organizations are called "${ref}". Pass the id: ${choices}.`
      : `No organization "${ref}". The user's organizations: ${choices}.`
  );
}

/** `organizationTo`, and the caller must be one of its admins. */
async function adminOrganizationTo(ctx: ToolContext, ref: string): Promise<OrganizationMembership> {
  const organization = await organizationTo(ctx, ref);
  if (!isWorkspaceAdmin(organization.role)) {
    throw new ToolError("Only the organization's admins can do that");
  }
  return organization;
}

/** Run a store call, its expected refusals as tool errors. */
async function refusable<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof WorkspaceError || err instanceof OrganizationError) {
      throw new ToolError(err.message);
    }
    throw err;
  }
}

/** The repository `ref` names (id, name or URL) in a workspace, with the caller's own access. */
async function resolveWorkspaceRepository(workspaceId: string, userId: string, ref: string) {
  const repositories = await listRepositories(workspaceId, userId);
  const value = ref.trim();
  const match = repositories.find(
    (repository) =>
      repository.id === value ||
      same(repository.name, value) ||
      sameRepositoryUrl(repository.url, value)
  );
  if (match) return match;
  const names = repositories.map((repository) => repository.name).join(", ");
  throw new ToolError(
    `No repository "${ref}" in this workspace.${names ? ` Repositories: ${names}.` : " It has none."}`
  );
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sameRepositoryUrl = (a: string, b: string) =>
  same(a.trim().replace(/\/+$/, "").replace(/\.git$/, ""), b.trim().replace(/\/+$/, "").replace(/\.git$/, ""));

/** A workspace as a member sees it; settings fields stay for admins. */
function workspaceView(workspace: Workspace, role: WorkspaceRole) {
  const base = {
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    description: workspace.description,
    role,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  };
  return isWorkspaceAdmin(role)
    ? {
        ...base,
        autoMerge: workspace.autoMerge,
        waitForCi: workspace.waitForCi,
      }
    : base;
}

/** A workspace as a member sees it, with the organization that owns it. */
const memberView = (workspace: WorkspaceMembership) => ({
  ...workspaceView(workspace, workspace.role),
  organization: workspace.organization,
});

/** The ids of every workspace the caller can open. */
async function callerWorkspaceIds(ctx: ToolContext): Promise<string[]> {
  return (await listWorkspaces(actor(ctx))).map((workspace) => workspace.id);
}

/**
 * The sessions a director may read: the caller's own, and the workspace-owned
 * task and workflow transcripts every member may read. Another member's chat
 * (or its subagents) is never included.
 */
const directorReadable = (userId: string): SQL =>
  or(
    eq(sessions.userId, userId),
    inArray(sessions.kind, ["task", "workflow"]),
    // A task session's subagent transcripts belong to the task too.
    and(
      eq(sessions.kind, "subagent"),
      sql`exists (
        select 1 from ${sessions} parent
        where parent.id = ${sessions.parentSessionId} and parent.kind = 'task'
      )`
    )
  )!;

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");
const noNul = (value: string) => value.replaceAll("\0", "");
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * A task status from the board's own names (`in_review`, `done`, ...). The
 * label the board shows ("In review") is accepted as well, since a person or a
 * model may name it either way; anything else is refused with the names there
 * are, so no status is ever invented.
 */
function boardStatus(value: string): TaskStatus {
  const name = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (isTaskStatus(name)) return name;
  throw new ToolError(
    `Unknown task status "${oneLine(value).slice(0, 40)}". The board's statuses are ${TASK_STATUSES.join(", ")}.`
  );
}

/** `true` when one of the session's messages has a version matching LIKE. */
function versionMatches(like: string): SQL {
  return sql`exists (
    select 1 from ${messages}
    where ${messages.sessionId} = ${sessions.id}
      and ${jsonSomeIlike(messages.versions, like)}
  )`;
}

/** A session's owner name, or "the workspace" for automatic transcripts. */
const ownerName = (name: string | null, userId: string | null) =>
  userId ? (name ?? "a deleted account") : "the workspace";

/** The assignee value that means "nobody". */
const isNone = (value: string) => value.trim().toLowerCase() === "none";

/** The display label of a snake_case status or priority value. */
function titleLabel(value: string): string {
  const text = value.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** One line describing an update's activity entry, as `update_workspace_task` returns it. */
function describeTaskChange(entry: TaskActivity): string {
  switch (entry.kind) {
    case "title":
      return `title → “${entry.to}”`;
    case "status":
      return `status → ${titleLabel(entry.to)}`;
    case "priority":
      return `priority → ${titleLabel(entry.to)}`;
    case "assignee":
      return `assignee → ${entry.to?.name ?? "unassigned"}`;
    case "labels": {
      const names = (labels: { name: string }[]) => labels.map((label) => label.name);
      return [
        ...(entry.added.length ? [`labels + ${names(entry.added).join(", ")}`] : []),
        ...(entry.removed.length ? [`labels − ${names(entry.removed).join(", ")}`] : []),
      ].join("; ");
    }
    default:
      return entry.kind;
  }
}

/** The task's session id, or `null` while no manager works on it. */
async function taskSessionId(tx: Tx, taskId: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.taskId, taskId), eq(sessions.kind, "task")))
    .limit(1);
  return row?.id ?? null;
}

/** One task with its description, names and links, as the director's task tools show it. */
async function taskViewIn(
  tx: Tx,
  workspace: { id: string; slug: string },
  task: Task,
  sessionId: string | null
) {
  // Tasks are assigned to members.
  const [assignee] = task.assigneeId
    ? await tx
        .select({ name: sql<string>`coalesce(nullif(trim(${users.name}), ''), substr(${users.email}, 1, instr(${users.email}, '@') - 1))` })
        .from(users)
        .where(eq(users.id, task.assigneeId))
        .limit(1)
    : [];
  const labelRows = task.labelIds.length
    ? await tx
        .select({ id: taskLabels.id, name: taskLabels.name })
        .from(taskLabels)
        .where(
          and(eq(taskLabels.workspaceId, workspace.id), inArray(taskLabels.id, task.labelIds))
        )
    : [];
  const labelNames = new Map(labelRows.map((row) => [row.id, row.name]));
  return {
    id: task.id,
    number: task.number,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    assignee: assignee?.name ?? null,
    labels: task.labelIds.flatMap((id) => labelNames.get(id) ?? []),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt,
    archivedAt: task.archivedAt,
    archived: task.archivedAt !== null,
    workspace: { id: workspace.id, slug: workspace.slug },
    sessionId,
    url: taskHref(task.id),
  };
}

/** A compact session row for `list_workspace_sessions`. */
function sessionSummary(row: {
  id: string;
  title: string;
  kind: string;
  userId: string | null;
  owner: string | null;
  createdAt: Date;
  updatedAt: Date;
  activeRun: { status: string; waiting?: string } | null;
  lastRun: { status: string; error?: string } | null;
}) {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    owner: ownerName(row.owner, row.userId),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    activeRun: row.activeRun
      ? { status: row.activeRun.status, ...(row.activeRun.waiting && { waiting: row.activeRun.waiting }) }
      : null,
    lastRun: row.lastRun
      ? { status: row.lastRun.status, ...(row.lastRun.error && { error: row.lastRun.error }) }
      : null,
  };
}

/** A run issue as a tool shows it: the console output shortened. */
function issueView(issue: ReturnType<typeof toRunIssue>) {
  const { output, ...details } = issue.details;
  return {
    id: issue.id,
    runId: issue.runId,
    sessionId: issue.sessionId,
    attempt: issue.attempt,
    source: issue.source,
    kind: issue.kind,
    message: issue.message,
    createdAt: issue.createdAt,
    details: {
      ...details,
      ...(typeof output === "string" && output && { output: tail(output, ISSUE_OUTPUT_CHARS) }),
    },
  };
}

export const directorTools = {
  // -------------------------------------------------------------------------
  // Workspaces
  // -------------------------------------------------------------------------

  async listWorkspaces(ctx: ToolContext, input: ListWorkspacesInput) {
    const userId = actor(ctx);
    const memberships = await listWorkspaces(userId);
    const visible = input.adminOnly ? memberships.filter((w) => isWorkspaceAdmin(w.role)) : memberships;
    return json({
      workspaces: visible.map(memberView),
      total: visible.length,
    });
  },

  async getWorkspace(ctx: ToolContext, input: GetWorkspaceInput) {
    const { workspace, role } = await accessTo(ctx, input.workspace);
    const mine = (await listWorkspaces(actor(ctx))).find(({ id }) => id === workspace.id);
    return json({ workspace: mine ? memberView(mine) : workspaceView(workspace, role) });
  },

  async createWorkspace(ctx: ToolContext, input: CreateWorkspaceInput) {
    const userId = actor(ctx);
    const organization =
      input.organization !== undefined && (await organizationTo(ctx, input.organization));
    const workspace = await refusable(() =>
      createWorkspace(userId, {
        name: input.name,
        description: input.description ?? "",
        ...(organization && { organizationId: organization.id }),
      })
    );
    return json({ workspace });
  },

  async updateWorkspace(ctx: ToolContext, input: UpdateWorkspaceInput) {
    const userId = actor(ctx);
    const { workspace } = await adminAccessTo(ctx, input.workspace);
    const organization =
      input.organization !== undefined && (await organizationTo(ctx, input.organization));
    const updated = await refusable(() =>
      updateWorkspace(userId, workspace.id, {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.autoMerge !== undefined && { autoMerge: input.autoMerge }),
        ...(input.waitForCi !== undefined && { waitForCi: input.waitForCi }),
        ...(organization && { organizationId: organization.id }),
      })
    );
    if (!updated) throw new ToolError(NOT_FOUND);
    return json({ workspace: updated });
  },

  // -------------------------------------------------------------------------
  // Members
  // -------------------------------------------------------------------------

  async listWorkspaceMembers(ctx: ToolContext, input: ListWorkspaceMembersInput) {
    // The Members settings page is admin-only, and so is the member list: a
    // plain member can't read every teammate's email.
    const { workspace } = await adminAccessTo(ctx, input.workspace);
    return json({ members: await listWorkspaceMembers(workspace.id) });
  },

  // People belong to the organization, which gives them its workspaces
  //.

  async listOrganizations(ctx: ToolContext) {
    return json({ organizations: await listOrganizations(actor(ctx)) });
  },

  async listOrganizationMembers(ctx: ToolContext, input: ListOrganizationMembersInput) {
    // For admins, as `listWorkspaceMembers` is: it has everyone's email.
    const { id } = await adminOrganizationTo(ctx, input.organization);
    return json({ members: await listOrganizationMembers(id) });
  },

  async searchOrganizationUsers(ctx: ToolContext, input: SearchOrganizationUsersInput) {
    const { id } = await adminOrganizationTo(ctx, input.organization);
    const query = noNul(input.query).trim();
    if (!query) throw new ToolError("Pass a name or email to search for.");
    return json({
      users: await searchOrganizationUsers(id, query),
      note: "Accounts already in this organization are left out. add_organization_member adds one by id.",
    });
  },

  async addOrganizationMember(ctx: ToolContext, input: AddOrganizationMemberInput) {
    const { id } = await adminOrganizationTo(ctx, input.organization);
    if (!isUuid(input.user)) throw new ToolError("Account not found");
    const member = await refusable(() =>
      addOrganizationMember(id, { userId: input.user, role: input.role ?? "member" })
    );
    return json({ member });
  },

  async updateOrganizationMember(ctx: ToolContext, input: UpdateOrganizationMemberInput) {
    const { id } = await adminOrganizationTo(ctx, input.organization);
    const member = await refusable(() =>
      updateOrganizationMemberRole(id, input.user, { role: input.role })
    );
    return json({ member });
  },

  async removeOrganizationMember(ctx: ToolContext, input: RemoveOrganizationMemberInput) {
    const { id, name } = await adminOrganizationTo(ctx, input.organization);
    if (!(await refusable(() => removeOrganizationMember(id, input.user)))) {
      throw new ToolError("Member not found");
    }
    return `Removed the member from "${name}" and all its workspaces.`;
  },

  // -------------------------------------------------------------------------
  // Repositories
  // -------------------------------------------------------------------------

  async listWorkspaceRepositories(ctx: ToolContext, input: ListWorkspaceRepositoriesInput) {
    const { workspace } = await accessTo(ctx, input.workspace);
    return json({ repositories: await listRepositories(workspace.id, actor(ctx)) });
  },

  async addWorkspaceRepository(ctx: ToolContext, input: AddWorkspaceRepositoryInput) {
    const userId = actor(ctx);
    const { workspace } = await adminAccessTo(ctx, input.workspace);
    if (input.public && input.credentialId) {
      throw new ToolError("Choose either public: true or a credentialId, not both.");
    }
    try {
      const repository = await createRepository(workspace.id, userId, {
        url: input.url,
        ...(input.name !== undefined && { name: input.name }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.defaultBranch !== undefined && { defaultBranch: input.defaultBranch }),
        ...(input.public
          ? { credentialId: null }
          : input.credentialId !== undefined
            ? { credentialId: input.credentialId }
            : {}),
        ...(input.deleteBranchAfterMerge !== undefined && {
          deleteBranchAfterMerge: input.deleteBranchAfterMerge,
        }),
        ...(input.readOnly !== undefined && { readOnly: input.readOnly }),
      });
      return json({ repository });
    } catch (err) {
      if (err instanceof GitStoreError) throw new ToolError(err.message);
      throw err;
    }
  },

  async updateWorkspaceRepository(ctx: ToolContext, input: UpdateWorkspaceRepositoryInput) {
    const userId = actor(ctx);
    const { workspace } = await adminAccessTo(ctx, input.workspace);
    const repository = await resolveWorkspaceRepository(workspace.id, userId, input.repository);
    const changes = {
      ...(input.name !== undefined && { name: input.name }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.defaultBranch !== undefined && { defaultBranch: input.defaultBranch }),
      ...(input.deleteBranchAfterMerge !== undefined && {
        deleteBranchAfterMerge: input.deleteBranchAfterMerge,
      }),
      ...(input.readOnly !== undefined && { readOnly: input.readOnly }),
      ...(input.refresh !== undefined && { refresh: input.refresh }),
    };
    if (!Object.keys(changes).length) {
      throw new ToolError(
        "Nothing to change. Pass at least one of name, description, defaultBranch, deleteBranchAfterMerge, readOnly or refresh."
      );
    }
    try {
      const updated = await updateRepository(workspace.id, userId, repository.id, changes);
      if (!updated) throw new ToolError("Repository not found in this workspace.");
      return json({ repository: updated });
    } catch (err) {
      if (err instanceof GitStoreError) throw new ToolError(err.message);
      throw err;
    }
  },

  async deleteWorkspaceRepository(ctx: ToolContext, input: DeleteWorkspaceRepositoryInput) {
    const userId = actor(ctx);
    const { workspace } = await adminAccessTo(ctx, input.workspace);
    const repository = await resolveWorkspaceRepository(workspace.id, userId, input.repository);
    if (!(await deleteRepository(workspace.id, repository.id))) {
      throw new ToolError("Repository not found in this workspace.");
    }
    return json({
      deleted: true,
      repository: {
        id: repository.id,
        name: repository.name,
        url: repository.url,
        workspace: { id: workspace.id, slug: workspace.slug },
      },
      note: "Removed it from the workspace. Branches already pushed to the host stay there.",
    });
  },

  // -------------------------------------------------------------------------
  // Model secrets: the user's own
  // -------------------------------------------------------------------------

  async listModelSecrets(ctx: ToolContext) {
    return json({
      secrets: await listUserModelSecrets(actor(ctx)),
      note: "Values are never returned; only the last four characters are shown. The user adds or replaces them in Settings → Model secrets.",
    });
  },

  async deleteModelSecret(ctx: ToolContext, input: DeleteModelSecretInput) {
    try {
      return (await deleteUserModelSecret(actor(ctx), input.name))
        ? "Deleted the model secret. Runs that start from now on use the worker's own credentials for that provider."
        : "That model secret wasn't set.";
    } catch (err) {
      if (err instanceof ModelSecretsError) throw new ToolError(err.message);
      throw err;
    }
  },

  // -------------------------------------------------------------------------
  // Agents
  // -------------------------------------------------------------------------

  async listWorkspaceAgents(ctx: ToolContext, input: ListWorkspaceAgentsInput) {
    const { workspace } = await accessTo(ctx, input.workspace);
    // The user's own agents: each member has theirs.
    const agents = await listAgents({ workspaceId: workspace.id, userId: actor(ctx) });
    return json({
      agents: agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        description: agent.description,
        role: agent.role,
        runtimes: agent.runtimes,
        isDefault: agent.isDefault,
        ...(agent.fullAccess && { fullAccess: true }),
        available: !agent.issues.some((issue) => issue.level === "error"),
        issues: agent.issues,
        createdAt: agent.createdAt,
        updatedAt: agent.updatedAt,
      })),
    });
  },

  // Agents are the user's own: any member may create
  // theirs, and nobody reads or changes another member's.
  async createWorkspaceAgent(ctx: ToolContext, input: CreateWorkspaceAgentInput) {
    const { workspace } = await accessTo(ctx, input.workspace);
    try {
      const agent = await createAgent(
        {
          name: input.name,
          description: input.description ?? "",
          role: input.role,
          instructions: input.instructions,
          runtimes: input.runtimes,
          ...(input.isDefault !== undefined && { isDefault: input.isDefault }),
        },
        { workspaceId: workspace.id, userId: actor(ctx) }
      );
      return json({ agent });
    } catch (err) {
      if (err instanceof AgentError) throw new ToolError(err.message);
      throw err;
    }
  },

  async updateWorkspaceAgent(ctx: ToolContext, input: UpdateWorkspaceAgentInput) {
    const { workspace } = await accessTo(ctx, input.workspace);
    try {
      const agent = await updateAgent(
        input.agent,
        {
          ...(input.name !== undefined && { name: input.name }),
          ...(input.description !== undefined && { description: input.description }),
          ...(input.instructions !== undefined && { instructions: input.instructions }),
          ...(input.runtimes !== undefined && { runtimes: input.runtimes }),
          ...(input.isDefault !== undefined && { isDefault: input.isDefault }),
        },
        { workspaceId: workspace.id, userId: actor(ctx) }
      );
      if (!agent) throw new ToolError("You have no agent with that id in this workspace.");
      return json({ agent });
    } catch (err) {
      if (err instanceof AgentError) throw new ToolError(err.message);
      throw err;
    }
  },

  async deleteWorkspaceAgent(ctx: ToolContext, input: DeleteWorkspaceAgentInput) {
    const { workspace } = await accessTo(ctx, input.workspace);
    if (!(await deleteAgent(input.agent, { workspaceId: workspace.id, userId: actor(ctx) }))) {
      throw new ToolError("You have no agent with that id in this workspace.");
    }
    return "Deleted the agent.";
  },

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  async listWorkspaceSessions(ctx: ToolContext, input: ListWorkspaceSessionsInput) {
    const userId = actor(ctx);
    const { workspace } = await accessTo(ctx, input.workspace);
    const limit = input.limit ?? 20;
    const query = noNul(input.query?.trim() ?? "");
    const like = query ? `%${escapeLike(query)}%` : "";
    // Chats the caller owns, and the workspace-owned transcripts every member
    // may read. Another member's chat is never listed.
    const where = and(
      eq(sessions.workspaceId, workspace.id),
      inArray(sessions.kind, ["chat", "task", "workflow"]),
      directorReadable(userId),
      like
        ? or(ilike(sessions.title, like), versionMatches(like))!
        : undefined
    );
    const rows = await db()
      .select({
        id: sessions.id,
        title: sessions.title,
        kind: sessions.kind,
        userId: sessions.userId,
        owner: users.name,
        createdAt: sessions.createdAt,
        updatedAt: sessions.updatedAt,
        activeRun: sessions.activeRun,
        lastRun: sessions.lastRun,
      })
      .from(sessions)
      .leftJoin(users, eq(users.id, sessions.userId))
      .where(where)
      .orderBy(desc(sessions.updatedAt), desc(sessions.id))
      .limit(limit);
    return json({
      sessions: rows.map(sessionSummary),
      ...(query && !rows.length && {
        note: `No session of yours in this workspace matches "${query}".`,
      }),
    });
  },

  async readSession(ctx: ToolContext, input: ReadSessionInput, tx: Tx) {
    const userId = actor(ctx);
    const { workspace } = await accessTo(ctx, input.workspace);
    const id = input.session.trim();
    if (!isUuid(id)) {
      throw new ToolError("That is not a session id; list_workspace_sessions lists them.");
    }
    const [readable] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.id, id), eq(sessions.workspaceId, workspace.id), directorReadable(userId)));
    if (!readable) {
      throw new ToolError(
        "No session with that id that you can read in this workspace. list_workspace_sessions lists yours and the workspace's task and workflow transcripts."
      );
    }
    // Its messages page as the workspace session tool returns them, but this
    // handler has already checked the caller may read the session.
    return sessionTools.getSession(
      { ...ctx, workspaceId: workspace.id, workspaceSlug: workspace.slug },
      { session: id, offset: input.offset, limit: input.limit },
      tx
    );
  },

  async startManagerSession(ctx: ToolContext, input: StartManagerSessionInput, tx: Tx) {
    const userId = actor(ctx);
    const { workspace } = await accessTo(ctx, input.workspace);
    let agentId: string | undefined;
    if (input.agent) {
      const ref = input.agent.trim();
      const managers = await listAgents({ workspaceId: workspace.id, userId }, "manager");
      const agent = managers.find(
        (candidate) =>
          candidate.id === ref || candidate.name.toLowerCase() === ref.toLowerCase()
      );
      if (!agent) throw new ToolError(`You have no manager agent "${ref}" in this workspace.`);
      agentId = agent.id;
    }
    // Refuse before creating an empty chat when no manager can run.
    const manager = await managerForRun(tx, agentId, null, { workspaceId: workspace.id, userId });
    if (!manager.ok) throw new ToolError(manager.error);
    // Imported here, not at the top: `sessions-store` and `runs` reach the
    // registry, which imports this module. A static import would close a cycle
    // that breaks when this module is imported first.
    const { createSession, deleteSession } = await import("../sessions-store.ts");
    const { startRun, RunError } = await import("../runs.ts");
    const session = await createSession(input.title, workspace.id, userId);
    try {
      const started = await startRun(
        session.id,
        { message: input.message, ...(agentId && { agentId }) },
        workspace.id,
        userId
      );
      return json({
        session: { id: session.id, title: session.title },
        ...started,
        url: sessionHref(session.id),
      });
    } catch (err) {
      // Don't leave an empty chat behind when the run could not start.
      await deleteSession(session.id, userId, workspace.id).catch(() => {});
      if (err instanceof RunError) throw new ToolError(err.message);
      throw err;
    }
  },

  async sendManagerMessage(ctx: ToolContext, input: SendManagerMessageInput) {
    const userId = actor(ctx);
    const { workspace } = await accessTo(ctx, input.workspace);
    const session = await ownChatSession(ctx, workspace.id, input.session);
    const { startRun, RunError } = await import("../runs.ts");
    try {
      const started = await startRun(
        session.id,
        { message: input.message },
        workspace.id,
        userId
      );
      return json({
        session: { id: session.id, title: session.title },
        ...started,
        url: sessionHref(session.id),
      });
    } catch (err) {
      if (err instanceof RunError) throw new ToolError(err.message);
      throw err;
    }
  },

  async retrySessionRun(ctx: ToolContext, input: RetrySessionRunInput) {
    const userId = actor(ctx);
    const { workspace } = await accessTo(ctx, input.workspace);
    const session = await ownChatSession(ctx, workspace.id, input.session);
    const { startRun, RunError } = await import("../runs.ts");
    try {
      // Re-queues the last prompt, exactly like pressing Retry in the chat.
      const started = await startRun(session.id, { regenerate: true }, workspace.id, userId);
      return json({
        session: { id: session.id, title: session.title },
        ...started,
        url: sessionHref(session.id),
        ...(input.note?.trim() && { note: input.note.trim() }),
      });
    } catch (err) {
      if (err instanceof RunError) throw new ToolError(err.message);
      throw err;
    }
  },

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  /**
   * A new task on one workspace's board, as a member creates it there: any
   * member may create tasks on the board, so membership (not admin) is the
   * check. Title, description, status, priority, assignee and labels are set
   * through the same store call the board's POST /tasks uses. Unlike the
   * board's own create route, an assigned manager is only recorded: this
   * handler runs inside the tool call's transaction and cannot start it.
   */
  async createWorkspaceTask(ctx: ToolContext, input: CreateWorkspaceTaskInput, tx: Tx) {
    const { workspace } = await accessTo(ctx, input.workspace);
    const status = input.status === undefined ? undefined : boardStatus(input.status);
    // Imported here, not at the top: `tasks-store` reaches `runs`, which
    // reaches the registry, which imports this module. A static import would
    // close a cycle that breaks when this module is imported first.
    const { TaskError, createTaskInTx, resolveAssigneeRef, resolveLabelRefs } = await import(
      "../tasks-store.ts"
    );
    try {
      const assignee = await resolveAssigneeRef(tx, input.assignee, workspace.id);
      const labels =
        input.labels === undefined
          ? undefined
          : await resolveLabelRefs(tx, input.labels, workspace.id);
      const task = await createTaskInTx(
        tx,
        {
          title: input.title,
          description: input.description,
          status,
          priority: input.priority,
          assigneeId: assignee?.id ?? null,
          ...(labels && { labelIds: labels.map((label) => label.id) }),
        },
        workspace.id,
        ctx.actor
      );
      return json({
        task: {
          id: task.id,
          number: task.number,
          title: task.title,
          status: task.status,
          workspace: { id: workspace.id, slug: workspace.slug },
        },
      });
    } catch (err) {
      if (err instanceof TaskError) throw new ToolError(err.message);
      throw err;
    }
  },

  /**
   * The boards of the workspaces the user can open, or of the one named. A
   * task is only read through a workspace the caller is a member of, exactly
   * like the board itself. Archived tasks are left out unless asked for.
   */
  async listWorkspaceTasks(ctx: ToolContext, input: ListWorkspaceTasksInput, tx: Tx) {
    const status = input.status === undefined ? undefined : boardStatus(input.status);
    const archived = input.archived ?? "exclude";
    // The named workspace, after the membership check, or every workspace the
    // caller can open when none is named.
    const scope = input.workspace
      ? [(await accessTo(ctx, input.workspace)).workspace]
      : await listWorkspaces(actor(ctx));
    if (!scope.length) return json({ tasks: [], total: 0 });
    const where = and(
      inArray(tasks.workspaceId, scope.map((workspace) => workspace.id)),
      archived === "exclude"
        ? isNull(tasks.archivedAt)
        : archived === "only"
          ? isNotNull(tasks.archivedAt)
          : undefined,
      status ? eq(tasks.status, status) : undefined
    );
    const limit = input.limit ?? TASK_LIST_LIMIT;
    const [rows, [count]] = await Promise.all([
      tx
        .select({
          id: tasks.id,
          number: tasks.number,
          title: tasks.title,
          status: tasks.status,
          priority: tasks.priority,
          archivedAt: tasks.archivedAt,
          workspaceId: tasks.workspaceId,
          // A task has at most one session.
          sessionId: sessions.id,
        })
        .from(tasks)
        .leftJoin(sessions, and(eq(sessions.taskId, tasks.id), eq(sessions.kind, "task")))
        .where(where)
        .orderBy(desc(tasks.createdAt), desc(tasks.number), desc(tasks.id))
        .limit(limit),
      tx.select({ total: sql<number>`count(*)` }).from(tasks).where(where),
    ]);
    const slugOf = new Map(scope.map((workspace) => [workspace.id, workspace.slug]));
    const total = count?.total ?? rows.length;
    return json({
      tasks: rows.map((row) => {
        const slug = slugOf.get(row.workspaceId) ?? "";
        return {
          id: row.id,
          number: row.number,
          title: row.title,
          status: row.status,
          priority: row.priority,
          archivedAt: row.archivedAt?.toISOString() ?? null,
          workspace: { id: row.workspaceId, slug },
          sessionId: row.sessionId ?? null,
          url: taskHref(row.id),
        };
      }),
      total,
      ...(total > rows.length && {
        note: `Showing ${rows.length} of ${total}. Raise \`limit\` (at most 100) to see more.`,
      }),
    });
  },

  /**
   * One task in full: its description, names, timestamps and last 30 activity
   * entries, read through a workspace the caller can open.
   */
  async getWorkspaceTask(ctx: ToolContext, input: GetWorkspaceTaskInput, tx: Tx) {
    const { workspace } = await accessTo(ctx, input.workspace);
    // Imported here, not at the top: `tasks-store` reaches `runs`, which reaches
    // the registry, which imports this module. A static import would close a
    // cycle that breaks when this module is imported first.
    const { TaskError, getTask: getTaskDetail, resolveTaskRef } = await import("../tasks-store.ts");
    try {
      const row = await resolveTaskRef(tx, input.task, workspace.id);
      const detail = await getTaskDetail(row.id, workspace.id, 30, tx);
      if (!detail) throw new ToolError("Task not found in this workspace.");
      return json({
        task: await taskViewIn(tx, workspace, detail.task, await taskSessionId(tx, row.id)),
        activity: detail.activity,
      });
    } catch (err) {
      if (err instanceof TaskError) throw new ToolError(err.message);
      throw err;
    }
  },

  /**
   * Edit any field of one task, or archive/restore it. The board lets any
   * member edit a task (no admin needed, unlike its settings), so this does
   * too. The board's own update runs, so the activity entries, the completion
   * time, the workflow triggers and the inbox notice all follow it. Assigning
   * a manager records the assignee only: people start the manager from the
   * task page.
   */
  async updateWorkspaceTask(ctx: ToolContext, input: UpdateWorkspaceTaskInput, tx: Tx) {
    const { workspace } = await accessTo(ctx, input.workspace);
    const nothing =
      input.title === undefined &&
      input.description === undefined &&
      input.status === undefined &&
      input.priority === undefined &&
      input.assignee === undefined &&
      input.labels === undefined &&
      input.add_labels === undefined &&
      input.remove_labels === undefined &&
      input.archived === undefined;
    if (nothing) {
      throw new ToolError(
        "Nothing to change. Pass at least one of title, description, status, priority, assignee, labels, add_labels, remove_labels or archived."
      );
    }
    const { TaskError, resolveAssigneeRef, resolveLabelRefs, resolveTaskRef, updateTaskInTx } =
      await import("../tasks-store.ts");
    try {
      const row = await resolveTaskRef(tx, input.task, workspace.id);
      const status = input.status === undefined ? undefined : boardStatus(input.status);
      const assignee =
        input.assignee === undefined
          ? undefined
          : isNone(input.assignee)
            ? null
            : await resolveAssigneeRef(tx, input.assignee, workspace.id);
      const labelIds =
        input.labels === undefined
          ? undefined
          : (await resolveLabelRefs(tx, input.labels, workspace.id)).map((label) => label.id);
      const addLabelIds =
        input.add_labels === undefined
          ? undefined
          : (await resolveLabelRefs(tx, input.add_labels, workspace.id)).map((label) => label.id);
      const removeLabelIds =
        input.remove_labels === undefined
          ? undefined
          : (await resolveLabelRefs(tx, input.remove_labels, workspace.id)).map((label) => label.id);
      const result = await updateTaskInTx(
        tx,
        row.id,
        {
          title: input.title,
          description: input.description,
          status,
          priority: input.priority,
          ...(assignee !== undefined && { assigneeId: assignee?.id ?? null }),
          ...(labelIds !== undefined && { labelIds }),
          ...(addLabelIds !== undefined && { addLabelIds }),
          ...(removeLabelIds !== undefined && { removeLabelIds }),
          archived: input.archived,
        },
        workspace.id,
        ctx.actor
      );
      if (!result) throw new ToolError("Task not found in this workspace.");
      const changes = result.activity.map(describeTaskChange);
      // A description edit and an archive change have no activity entry of
      // their own; report them here so the model knows what happened.
      if (
        input.description !== undefined &&
        input.description.replaceAll("\u0000", "").trim() !== row.description
      ) {
        changes.push("description updated");
      }
      const wasArchived = row.archivedAt !== null;
      const nowArchived = result.task.archivedAt !== null;
      if (wasArchived !== nowArchived) changes.push(nowArchived ? "archived" : "restored");
      return json({
        task: await taskViewIn(
          tx,
          workspace,
          result.task,
          await taskSessionId(tx, result.task.id)
        ),
        changes,
        changed: changes.length > 0,
      });
    } catch (err) {
      if (err instanceof TaskError) throw new ToolError(err.message);
      throw err;
    }
  },

  /** Add a comment to one task's activity log, through a workspace the caller can open. */
  async commentOnWorkspaceTask(ctx: ToolContext, input: CommentOnWorkspaceTaskInput, tx: Tx) {
    const { workspace } = await accessTo(ctx, input.workspace);
    const { TaskError, addCommentInTx, resolveTaskRef } = await import("../tasks-store.ts");
    try {
      const row = await resolveTaskRef(tx, input.task, workspace.id);
      const comment = await addCommentInTx(
        tx,
        row.id,
        { body: input.body },
        workspace.id,
        ctx.actor
      );
      if (!comment) throw new ToolError("Task not found in this workspace.");
      return json({
        task: {
          id: row.id,
          number: row.number,
          title: row.title,
          workspace: { id: workspace.id, slug: workspace.slug },
        },
        comment,
      });
    } catch (err) {
      if (err instanceof TaskError) throw new ToolError(err.message);
      throw err;
    }
  },

  /**
   * Delete one task for good, as deleting it on the board does: its activity
   * and comments go, and its session is deleted the way deleting a chat is
   * (runs stopped, files removed).
   */
  async deleteWorkspaceTask(ctx: ToolContext, input: DeleteWorkspaceTaskInput, tx: Tx) {
    const { workspace } = await accessTo(ctx, input.workspace);
    const { TaskError, deleteTask, resolveTaskRef } = await import("../tasks-store.ts");
    let row;
    try {
      row = await resolveTaskRef(tx, input.task, workspace.id);
    } catch (err) {
      if (err instanceof TaskError) throw new ToolError(err.message);
      throw err;
    }
    if (!(await deleteTask(row.id, workspace.id))) {
      throw new ToolError("Task not found in this workspace.");
    }
    return json({
      deleted: true,
      task: {
        id: row.id,
        number: row.number,
        title: row.title,
        workspace: { id: workspace.id, slug: workspace.slug },
      },
    });
  },

  // -------------------------------------------------------------------------
  // Escalations and the user's inbox
  // -------------------------------------------------------------------------

  async listEscalations(ctx: ToolContext, input: ListEscalationsInput) {
    const userId = actor(ctx);
    let workspaceId: string | undefined;
    if (input.workspace) workspaceId = (await accessTo(ctx, input.workspace)).workspace.id;
    // The store applies the same visibility as the landing page: the caller's
    // own sessions' escalations, workspace-owned ones, and every escalation in
    // a workspace they administer. Another member's chat stays private.
    const escalations = await listVisibleEscalations(userId, {
      status: input.status ?? "open",
      ...(workspaceId && { workspaceId }),
      limit: input.limit ?? 20,
    });
    return json({ escalations });
  },

  async resolveEscalation(ctx: ToolContext, input: ResolveEscalationInput) {
    const userId = actor(ctx);
    const id = input.escalation.trim();
    if (!isUuid(id)) throw new ToolError("That is not an escalation id.");
    const status = input.status ?? "resolved";
    const escalation = await resolveVisibleEscalation(
      userId,
      id,
      status,
      noNul(input.note ?? "").trim()
    );
    if (!escalation) {
      throw new ToolError(
        "No escalation with that id that you may resolve. You can resolve your own sessions' escalations, or any in a workspace you administer."
      );
    }
    // Record which director session took it; the store's resolution already
    // checked the caller's access.
    await db()
      .update(escalations)
      .set({ directorSessionId: ctx.sessionId, updatedAt: new Date() })
      .where(eq(escalations.id, id));
    return json({ escalation: { ...escalation, directorSessionId: ctx.sessionId } });
  },

  async notifyUser(ctx: ToolContext, input: NotifyUserInput, tx: Tx) {
    const userId = actor(ctx);
    const { workspace } = await accessTo(ctx, input.workspace);
    const body = noNul(input.body ?? "").trim();
    let sessionId: string | null = null;
    if (input.session) {
      const session = await readableSession(ctx, workspace.id, input.session);
      sessionId = session.id;
    }
    const title = oneLine(noNul(input.title)).slice(0, 200);
    if (!title) throw new ToolError("`title` can't be empty.");
    const item = await createInboxItemInTx(tx, workspace.id, userId, {
      kind: input.kind ?? "failure",
      title,
      sender: "Director",
      preview:
        oneLine(body).length > PREVIEW_CHARS
          ? `${oneLine(body).slice(0, PREVIEW_CHARS - 1)}…`
          : oneLine(body),
      body,
      sessionId,
    });
    return json({
      item: {
        id: item.id,
        kind: item.kind,
        title: item.title,
        workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
        sessionId: item.sessionId ?? null,
      },
      note: "The user's inbox shows it; no email or push is sent in this release.",
    });
  },

  // -------------------------------------------------------------------------
  // Insights
  // -------------------------------------------------------------------------

  async getPlatformOverview(ctx: ToolContext, _input: GetPlatformOverviewInput, tx: Tx) {
    const userId = actor(ctx);
    const workspaceIds = await callerWorkspaceIds(ctx);
    const [[runCounts], [taskCounts], [inboxCounts], openEscalations] = await Promise.all([
      tx
        .select({
          active: sql<number>`count(*) filter (where ${runs.status} in ('queued', 'running'))`,
          failed: sql<number>`count(*) filter (where ${runs.status} = 'failed' and coalesce(${runs.finishedAt}, ${runs.createdAt}) >= ${ago(24 * 60 * 60_000)})`,
        })
        .from(runs)
        .innerJoin(sessions, eq(sessions.id, runs.sessionId))
        .where(countedFor(userId, workspaceIds)),
      tx
        .select({
          open: sql<number>`count(*) filter (where ${tasks.status} in ('backlog', 'todo', 'in_progress', 'in_review'))`,
          review: sql<number>`count(*) filter (where ${tasks.status} = 'in_review')`,
        })
        .from(tasks)
        .where(and(inArray(tasks.workspaceId, workspaceIds), isNull(tasks.archivedAt))),
      tx
        .select({ unread: sql<number>`count(*)` })
        .from(inboxItems)
        .where(
          and(
            eq(inboxItems.userId, userId),
            eq(inboxItems.archived, false),
            eq(inboxItems.unread, true),
            inArray(inboxItems.workspaceId, workspaceIds)
          )
        ),
      openEscalationCount(userId),
    ]);
    return json({
      workspaces: workspaceIds.length,
      activeRuns: runCounts?.active ?? 0,
      failedRuns24h: runCounts?.failed ?? 0,
      openTasks: taskCounts?.open ?? 0,
      tasksInReview: taskCounts?.review ?? 0,
      openEscalations,
      unreadInbox: inboxCounts?.unread ?? 0,
    });
  },

  async listRunIssues(ctx: ToolContext, input: ListRunIssuesInput, tx: Tx) {
    const userId = actor(ctx);
    const limit = input.limit ?? 20;
    let workspaceId: string | undefined;
    if (input.workspace) {
      workspaceId = (await accessTo(ctx, input.workspace)).workspace.id;
    }
    const where: SQL[] = [];
    if (input.session) {
      const id = input.session.trim();
      if (!isUuid(id)) throw new ToolError("That is not a session id.");
      // The session names its workspace when none was given; the caller must
      // be able to open the workspace and read the session (another member's
      // chat is refused). A director session with no anchor has no workspace
      // to look its run issues up in.
      let sessionWorkspaceId = workspaceId;
      if (!sessionWorkspaceId) {
        const [row] = await tx
          .select({ workspaceId: sessions.workspaceId })
          .from(sessions)
          .where(eq(sessions.id, id));
        if (!row) throw new ToolError("No session with that id.");
        if (!row.workspaceId) {
          throw new ToolError("That session is not in a workspace.");
        }
        sessionWorkspaceId = row.workspaceId;
      }
      await accessTo(ctx, sessionWorkspaceId);
      const session = await readableSession(ctx, sessionWorkspaceId, id);
      where.push(eq(runIssues.sessionId, session.id));
    } else {
      // The caller's director sessions are in no workspace.
      where.push(
        workspaceId
          ? eq(runIssues.workspaceId, workspaceId)
          : or(
              inArray(runIssues.workspaceId, await callerWorkspaceIds(ctx)),
              and(eq(sessions.kind, "director"), eq(sessions.userId, userId))
            )!
      );
      // Without one named session, only issues the caller could investigate:
      // the caller's own sessions and workspace-owned task/workflow ones.
      where.push(or(isNull(runIssues.sessionId), directorReadable(userId))!);
    }
    const rows = await tx
      .select({ issue: runIssues })
      .from(runIssues)
      .leftJoin(sessions, eq(sessions.id, runIssues.sessionId))
      .where(and(...where))
      .orderBy(desc(runIssues.createdAt), runIssues.id)
      .limit(limit);
    return json({ issues: rows.map((row) => issueView(toRunIssue(row.issue))) });
  },
};

// ---------------------------------------------------------------------------
// Session access helpers
// ---------------------------------------------------------------------------

/** One of the caller's own chat sessions, for the tools that write into one. */
async function ownChatSession(ctx: ToolContext, workspaceId: string, ref: string) {
  const userId = actor(ctx);
  const id = ref.trim();
  if (!isUuid(id)) {
    throw new ToolError("That is not a session id; list_workspace_sessions lists them.");
  }
  const [session] = await db()
    .select({ id: sessions.id, title: sessions.title, kind: sessions.kind, userId: sessions.userId })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, id),
        eq(sessions.workspaceId, workspaceId),
        eq(sessions.userId, userId),
        eq(sessions.kind, "chat")
      )
    );
  if (!session) {
    throw new ToolError("No chat of yours with that id in this workspace. A director writes only in the user's own chat sessions.");
  }
  return session;
}

/** A session the caller may read: their own, or a workspace-owned transcript. */
async function readableSession(ctx: ToolContext, workspaceId: string, ref: string) {
  const userId = actor(ctx);
  const id = ref.trim();
  if (!isUuid(id)) throw new ToolError("That is not a session id.");
  const [session] = await db()
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, id), eq(sessions.workspaceId, workspaceId), directorReadable(userId)));
  if (!session) {
    throw new ToolError("No session with that id that you can read in this workspace.");
  }
  return session;
}
