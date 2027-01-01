// The platform tools a manager or subagent can call. Types only: the backend
// infers its validation from Zod, and
// these bare names and input shapes are for the UI renderers.
import type { AgentRole, RuntimeChoice } from "./agents.ts";
import type { KnowledgeLevel } from "./knowledge.ts";
import type { TaskPriority, TaskStatus } from "./tasks.ts";
import type { WorkspaceRole } from "./workspaces.ts";

export const PLATFORM_TOOLS = [
  "list_tasks",
  "get_task",
  "update_task",
  "comment_on_task",
  "search_sessions",
  "get_session",
  "list_agents",
  "list_workers",
  "spawn_subagents",
  "list_subagents",
  "get_subagent",
  "cancel_subagent",
  "retry_subagent",
  "list_repositories",
  "list_merges",
  "claim_merge",
  "finish_merge",
  "release_merge",
  "search_knowledge",
  "read_knowledge",
  // Workspace knowledge writes, manager-only and always confirmed by the user.
  "create_knowledge_article",
  "update_knowledge_article",
  "delete_knowledge_article",
  // Workspace connectors: any tool of a remote MCP
  // server the workspace added in Workspace → Connectors. Offered only to the
  // runs of a workspace with a usable connector, beside each connector tool
  // of its own (`<slug>__<tool>`, not listed here: the names are the
  // workspace's).
  "list_connector_tools",
  "call_connector_tool",
  // Director-only tools. A director acts as the
  // signed-in user across the workspaces that user can open.
  "list_workspaces",
  "get_workspace",
  "create_workspace",
  "update_workspace",
  "list_workspace_members",
  // Organizations own the workspaces, and people are added to them.
  "list_organizations",
  "list_organization_members",
  "search_organization_users",
  "add_organization_member",
  "update_organization_member",
  "remove_organization_member",
  "list_workspace_repositories",
  "add_workspace_repository",
  "update_workspace_repository",
  "delete_workspace_repository",
  "list_model_secrets",
  "delete_model_secret",
  "list_workspace_agents",
  "create_workspace_agent",
  "update_workspace_agent",
  "delete_workspace_agent",
  "list_workspace_sessions",
  "read_session",
  "start_manager_session",
  "send_manager_message",
  "retry_session_run",
  "list_workspace_tasks",
  "get_workspace_task",
  "create_workspace_task",
  "update_workspace_task",
  "comment_on_workspace_task",
  "delete_workspace_task",
  "list_escalations",
  "resolve_escalation",
  "notify_user",
  "get_platform_overview",
  "list_run_issues",
  // GitHub through the server's GitHub App (the installations connected to
  // the workspaces the user can open) or the user's own access tokens.
  "list_github_connections",
  "github_api",
] as const;

export type PlatformToolName = (typeof PLATFORM_TOOLS)[number];

/** Tasks are referenced by number (12 or "#12") or id. */
export type TaskRef = number | string;

export type ListTasksInput = {
  status?: TaskStatus[];
  /** A member's id, email or name, or "none" for unassigned. */
  assignee?: string;
  query?: string;
  limit?: number;
};

export type GetTaskInput = { task: TaskRef };

export type UpdateTaskInput = {
  task: TaskRef;
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  /** A member's id, email or name; `"none"` unassigns. */
  assignee?: string;
};

export type CommentOnTaskInput = { task: TaskRef; body: string };

/** `query` matches session titles and message text. */
export type SearchSessionsInput = {
  query?: string;
  limit?: number;
};

export type GetSessionInput = {
  /** Session id, as `search_sessions` returns it. */
  session: string;
  /** Messages to skip, oldest first. */
  offset?: number;
  limit?: number;
};

export type ListAgentsInput = Record<string, never>;

export type ListWorkersInput = Record<string, never>;

/** What `list_workers` returns: the workers that take the workspace's work, the one that goes first at the top. */
export type WorkspaceWorkerList = {
  /** The workspace's own sessions, on all of them. */
  workspace: { sessionsRunning: number; sessionsWaiting: number };
  workers: WorkerListing[];
};

/** A worker as a manager chooses by it. What the worker hasn't said is absent. */
export type WorkerListing = {
  /** Its id; `local` for the built-in one. */
  name: string;
  /** A run of this workspace can start there, once a slot is free. */
  available: boolean;
  /** Why not. */
  why?: string;
  /** It runs the manager that asks. */
  runsYou?: true;
  /** `WorkerSettings.priority`. */
  priority: number;
  /** `running` and `free` count every workspace's. */
  sessions: { running: number; inThisWorkspace: number; max: number; free: number };
  /** `machine`: directly on it, with full access; `machine-restricted`: guarded (architecture.md §10). */
  runsIn: "container" | "vm" | "machine" | "machine-restricted";
  /** E.g. "linux x64". */
  system?: string;
  gpu: {
    /** Subagents there can use it. */
    usable: boolean;
    name?: string;
    /** 0 to 100 for each GPU. */
    usedPercent?: number[];
    note?: string;
  };
  /** The machine's, in GiB. `perSessionGb` null: no limit of its own. */
  memory: { totalGb?: number; freeGb?: number; perSessionGb: number | null };
  cpu: { usedPercent?: number; perSession: number | null };
};

export type SpawnSubagentsInput = {
  subagents: {
    agent: string;
    title: string;
    prompt: string;
    task?: TaskRef;
    /** Session files to give the subagent, by path ("attachments/report.pdf") or id. */
    files?: string[];
    /** The only worker to run it, a name from `list_workers`. Left out or "any": any. */
    worker?: string;
  }[];
};

export type ListSubagentsInput = { status?: "active" | "finished" | "all" };

export type GetSubagentInput = { id: string };

export type CancelSubagentInput = { id: string };

/** `retry_subagent`: run a failed subagent again, in its own session. */
export type RetrySubagentInput = {
  id: string;
  /** What the subagent should know or change this time (up to 4,000 characters). */
  note?: string;
  /** Another worker agent to run it (id or name). Its own agent by default. */
  agent?: string;
  /** Another worker to run it on, or "any". By default the one chosen for it. */
  worker?: string;
};

export type ListRepositoriesInput = { query?: string };

/** `list_merges`: the workspace's merge queue. */
export type ListMergesInput = {
  /** A repository's name in this workspace. */
  repository?: string;
  /** The branch the merges land on. */
  into?: string;
  /** `active` (the default): queued, merging and in a conflict fix; `all` adds results. */
  state?: "active" | "merged" | "blocked" | "all";
  /** 1–50, default 20. */
  limit?: number;
};

export type ClaimMergeInput = {
  /** The repository's name in this workspace. */
  repository: string;
  /** The branch whose work is merged (the one that was pushed). */
  source: string;
  /** What you are doing with it, for the agents that read the queue (0–2,000). */
  note?: string;
};

export type FinishMergeInput = {
  repository: string;
  source: string;
  /**
   * `merged`: the work is on the target branch now. `ready`: the source branch
   * is clean for ApexBuild's own merge of a default branch. `blocked`: it can't
   * be merged, `note` says why.
   */
  state: "merged" | "ready" | "blocked";
  /** The merge commit on the target; the caller's last push to it when absent. */
  sha?: string;
  note?: string;
};

export type ReleaseMergeInput = { repository: string; source: string; note?: string };

/** One queued branch merge, as the merge tools return it. */
export type MergeEntry = {
  repository: string;
  /** The branch whose work is merged. */
  source: string;
  /** The commit of `source` being merged. */
  sha: string;
  /** The branch it lands on. */
  into: string;
  state: "pending" | "merging" | "merged" | "conflict" | "blocked";
  /** `git`: the merger merges and pushes `into`; `api`: ApexBuild merges it through GitHub. */
  mode: "git" | "api";
  /** The session the branch belongs to, by title. */
  session: string | null;
  claimedBy: {
    agent: string;
    /** The claiming session, by title. */
    session: string;
    sessionId: string;
    since: string;
    note: string | null;
  } | null;
  /**
   * GitHub Actions on `sha`, when the workspace waits for it: a pending merge
   * with `waiting` goes on by itself once the workflows pass. Null: not watched.
   */
  ci: "waiting" | "passed" | "failed" | null;
  /** Conflict fixers started for this commit. */
  attempts: number;
  /** The merge commit on `into`, when one was made. */
  mergeSha: string | null;
  error: string | null;
  updatedAt: string;
};

/** `search_knowledge`: a few words, e.g. "release checklist". */
export type SearchKnowledgeInput = {
  /** 1–200 characters; at least one word. */
  query: string;
  /** 1–20, default 8. */
  limit?: number;
  /** A workspace slug or id. Directors only; default: the session's workspace. */
  workspace?: string;
};

/** `read_knowledge`: an article's id, as search_knowledge or the environment lists it. */
export type ReadKnowledgeInput = {
  article: string;
  /** A workspace slug or id. Directors only; default: the session's workspace. */
  workspace?: string;
};

/**
 * `create_knowledge_article`: write a new article in the workspace's knowledge
 * base, after the user confirms it.
 */
export type CreateKnowledgeArticleInput = {
  title: string;
  summary?: string;
  body?: string;
  /** The code the first call returned, once the user replied "confirm <code>". */
  confirmation?: string;
};

/**
 * `update_knowledge_article`: change a workspace knowledge article after the
 * user confirms it. Send only the fields that change.
 */
export type UpdateKnowledgeArticleInput = {
  article: string;
  title?: string;
  summary?: string;
  body?: string;
  /** The article's `updatedAt` from read_knowledge; omit to edit the current version. */
  updatedAt?: string;
  /** The code the first call returned, once the user replied "confirm <code>". */
  confirmation?: string;
};

/** `delete_knowledge_article`: delete a workspace knowledge article for good, after the user confirms it. */
export type DeleteKnowledgeArticleInput = {
  article: string;
  /** The code the first call returned, once the user replied "confirm <code>". */
  confirmation?: string;
};

/** Tool names the runner offers itself (runner/src/git/tools.ts, runner/src/files.ts), not the backend. */
export const RUNNER_TOOLS = [
  "clone_repository",
  "fetch_repository",
  "push_repository",
  "send_file",
] as const;

export type RunnerToolName = (typeof RUNNER_TOOLS)[number];

/** `send_file`: attach a file from the agent's sandbox to its reply. */
export type SendFileInput = {
  /** Relative to the working directory, or absolute. */
  path: string;
  /** Name to show and download it as. Default: the file's own name. */
  name?: string;
};

/** A manager's view of a task, as the task tools return it. */
export type PlatformTask = {
  number: number;
  id: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee: string | null;
  url: string;
  /** Only in `get_task`. */
  description?: string;
};


// ---------------------------------------------------------------------------
// Director tools
// ---------------------------------------------------------------------------

/** A workspace, by slug or id. The handler resolves the caller's access. */
export type WorkspaceRef = string;

export type ListWorkspacesInput = {
  /** Only workspaces the caller administers. */
  adminOnly?: boolean;
};

export type GetWorkspaceInput = { workspace: WorkspaceRef };

/** An organization, by id or by its name when only one of the user's has it. */
export type OrganizationRef = string;

export type CreateWorkspaceInput = {
  name: string;
  description?: string;
  /** Default: the user's own organization. They must administer it. */
  organization?: OrganizationRef;
};

export type UpdateWorkspaceInput = {
  workspace: WorkspaceRef;
  name?: string;
  description?: string;
  autoMerge?: boolean;
  /** Merge only commits whose GitHub Actions workflows passed. */
  waitForCi?: boolean;
  /** Move it to this organization. The caller administers both. */
  organization?: OrganizationRef;
};

/** `list_workspace_repositories`: the workspace's repositories, with the caller's own access. */
export type ListWorkspaceRepositoriesInput = { workspace: WorkspaceRef };

/**
 * `add_workspace_repository`: attach a repository to a workspace. Admins only.
 * It is checked over HTTP with the admin's own credential (or without one for
 * a public repository), which becomes their access to it; other members whose
 * credentials can read it are connected in the background.
 */
export type AddWorkspaceRepositoryInput = {
  workspace: WorkspaceRef;
  /** HTTPS URL checked before saving. */
  url: string;
  /** Default: the URL's last path segment, lowercased. */
  name?: string;
  description?: string;
  /** Default: the branch the host names. */
  defaultBranch?: string;
  /** One of the admin's own credentials. Ignored when `public` is true. */
  credentialId?: string;
  /** Add it without a credential: anyone may clone it, read-only. */
  public?: boolean;
  /** Delete a session's branch once its work is merged. */
  deleteBranchAfterMerge?: boolean;
  /** Read-only in this workspace: agents clone it, never push. */
  readOnly?: boolean;
};

/** `update_workspace_repository`: change a repository's settings. Admins only. */
export type UpdateWorkspaceRepositoryInput = {
  workspace: WorkspaceRef;
  /** The repository's id, its name in this workspace, or its URL. */
  repository: string;
  name?: string;
  description?: string;
  defaultBranch?: string;
  deleteBranchAfterMerge?: boolean;
  readOnly?: boolean;
  /** Read the default branch from the host again with the admin's own access. */
  refresh?: boolean;
};

/** `delete_workspace_repository`: remove a repository from the workspace. Admins only. */
export type DeleteWorkspaceRepositoryInput = {
  workspace: WorkspaceRef;
  /** The repository's id, its name in this workspace, or its URL. */
  repository: string;
};

export type ListWorkspaceMembersInput = { workspace: WorkspaceRef };

export type ListOrganizationsInput = Record<string, never>;

export type ListOrganizationMembersInput = { organization: OrganizationRef };

export type SearchOrganizationUsersInput = {
  organization: OrganizationRef;
  /** A name or email to search the server's accounts for. */
  query: string;
};

export type AddOrganizationMemberInput = {
  organization: OrganizationRef;
  /** The account id, as `search_organization_users` returns it. */
  user: string;
  /** Default: "member". */
  role?: WorkspaceRole;
};

export type UpdateOrganizationMemberInput = {
  organization: OrganizationRef;
  /** The member's account id, as `list_organization_members` returns it. */
  user: string;
  role: WorkspaceRole;
};

export type RemoveOrganizationMemberInput = {
  organization: OrganizationRef;
  user: string;
};

/** `list_model_secrets`: the signed-in user's own model secrets (no values). */
export type ListModelSecretsInput = Record<string, never>;

/** `delete_model_secret`: remove one of the signed-in user's model secrets. */
export type DeleteModelSecretInput = { name: string };

export type ListWorkspaceAgentsInput = { workspace: WorkspaceRef };

export type CreateWorkspaceAgentInput = {
  workspace: WorkspaceRef;
  name: string;
  description?: string;
  role: Exclude<AgentRole, "director">;
  instructions: string;
  runtimes: RuntimeChoice[];
  isDefault?: boolean;
};

export type UpdateWorkspaceAgentInput = {
  workspace: WorkspaceRef;
  /** The agent id. */
  agent: string;
  name?: string;
  description?: string;
  instructions?: string;
  runtimes?: RuntimeChoice[];
  isDefault?: boolean;
};

export type DeleteWorkspaceAgentInput = {
  workspace: WorkspaceRef;
  agent: string;
};

export type ListWorkspaceSessionsInput = {
  workspace: WorkspaceRef;
  query?: string;
  limit?: number;
};

export type ReadSessionInput = {
  workspace: WorkspaceRef;
  session: string;
  offset?: number;
  limit?: number;
};

export type StartManagerSessionInput = {
  workspace: WorkspaceRef;
  /** What to ask the manager. */
  message: string;
  /** A manager agent id or name; default: the workspace's default manager. */
  agent?: string;
  title?: string;
};

export type SendManagerMessageInput = {
  workspace: WorkspaceRef;
  session: string;
  message: string;
};

export type RetrySessionRunInput = {
  workspace: WorkspaceRef;
  session: string;
  /** A note for the manager about why it is retried. */
  note?: string;
};

/**
 * `list_workspace_tasks`: the board across the workspaces the user can open.
 * Without `workspace` it covers every one of them.
 */
export type ListWorkspaceTasksInput = {
  /** A workspace slug or id; default: every workspace the user can open. */
  workspace?: WorkspaceRef;
  /**
   * One of the board's statuses: `backlog`, `todo`, `in_progress`,
   * `in_review`, `done`, `cancelled`. Its label ("In review") works too.
   */
  status?: TaskStatus;
  /**
   * Which tasks to list: `exclude` (default, the board), `include` (archived
   * tasks too) or `only` (archived tasks alone).
   */
  archived?: "exclude" | "include" | "only";
  /** 1–100, default 50. */
  limit?: number;
};

/** `get_workspace_task`: one task in full, with its description and activity log. */
export type GetWorkspaceTaskInput = {
  workspace: WorkspaceRef;
  /** The task's id, as `list_workspace_tasks` returns it, its number, or "#12". */
  task: TaskRef;
};

/** `create_workspace_task`: a task created on a workspace's board. */
export type CreateWorkspaceTaskInput = {
  workspace: WorkspaceRef;
  title: string;
  description?: string;
  /** One of the board's statuses; default: backlog. */
  status?: TaskStatus;
  /** Default: none. */
  priority?: TaskPriority;
  /** A workspace member's id, email or name. */
  assignee?: string;
  /** Label names (or ids) of the workspace's labels. */
  labels?: string[];
};

/** `update_workspace_task`: change any field of a task, or archive/restore it. */
export type UpdateWorkspaceTaskInput = {
  workspace: WorkspaceRef;
  task: TaskRef;
  title?: string;
  description?: string;
  /** One of the board's statuses. Its label ("In review") works too. */
  status?: TaskStatus;
  priority?: TaskPriority;
  /** A workspace member's id, email or name, or "none" to unassign. */
  assignee?: string;
  /** Label names (or ids) of the workspace's labels: replaces the task's labels. */
  labels?: string[];
  /** Labels to put on the task, keeping the rest. */
  add_labels?: string[];
  /** Labels to take off the task, keeping the rest. */
  remove_labels?: string[];
  /** true archives the task (it leaves the board; nothing is deleted), false restores it. */
  archived?: boolean;
};

/** `comment_on_workspace_task`: add a comment to a task's activity log. */
export type CommentOnWorkspaceTaskInput = {
  workspace: WorkspaceRef;
  task: TaskRef;
  body: string;
};

/** `delete_workspace_task`: delete a task for good, with its session. */
export type DeleteWorkspaceTaskInput = {
  workspace: WorkspaceRef;
  task: TaskRef;
};

export type ListEscalationsInput = {
  status?: "open" | "in_progress" | "resolved" | "dismissed" | "all";
  workspace?: WorkspaceRef;
  limit?: number;
};

export type ResolveEscalationInput = {
  escalation: string;
  /** What was done; kept on the escalation. */
  note?: string;
  status?: "resolved" | "dismissed";
};

export type NotifyUserInput = {
  workspace: WorkspaceRef;
  title: string;
  body?: string;
  /** The session it is about, for the inbox link. */
  session?: string;
  kind?: "failure" | "review" | "done" | "mention" | "workflow" | "approval";
};

export type GetPlatformOverviewInput = Record<string, never>;

export type ListRunIssuesInput = {
  workspace?: WorkspaceRef;
  session?: string;
  /** 1–100, default 20. */
  limit?: number;
};

/**
 * `list_github_connections`: the GitHub App installations connected to the
 * workspaces the user can open, what the director may reach through each and
 * with which permissions, and the repositories it reaches with the user's own
 * access token instead. Without `workspace` every one is covered.
 */
export type ListGitHubConnectionsInput = {
  workspace?: WorkspaceRef;
};

export type GitHubApiMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/**
 * `github_api`: one GitHub REST (or GraphQL) call through a workspace's
 * GitHub App connection, as the app, with the permissions its installation
 * granted. A workspace's repository no connection covers is reached with the
 * user's own access token, as the user.
 */
export type GitHubApiInput = {
  /** The workspace whose connection is used. */
  workspace: WorkspaceRef;
  method: GitHubApiMethod;
  /**
   * Relative to https://api.github.com, with its query:
   * "/repos/acme/web/issues?state=open", "/orgs/acme/teams", "/graphql".
   */
  path: string;
  /** The JSON body of a POST, PATCH, PUT or DELETE (GraphQL: `{ query, variables }`). */
  body?: Record<string, unknown>;
  /**
   * The connection's GitHub account, when the path names none (`/graphql`,
   * `/search/...`, `/installation/repositories`) and the workspace has more
   * than one connection.
   */
  account?: string;
  /** A media type, e.g. "application/vnd.github.diff". Default: GitHub's JSON. */
  accept?: string;
  /**
   * The code a destructive call returned, once the user confirmed it by
   * replying "confirm <code>".
   */
  confirmation?: string;
};

/**
 * What a destructive or knowledge-writing tool returns instead of acting when
 * the call is not confirmed yet. The chat shows it as a card with a Confirm
 * button that sends `confirm <code>`.
 */
export type ToolConfirmationRequest = {
  confirmationRequired: true;
  code: string;
  /** What the call does: "DELETE /repos/acme/web/git/refs/heads/old". */
  action: string;
  /** Why it needs confirming: "it deletes something on GitHub". */
  reason: string;
  /** The request body (a GraphQL query) or change, shortened, when it has one. */
  details?: string;
  /** The workspace the call changes; a server-wide call names "server". */
  workspace: string;
  /** What the call changes when it isn't one workspace. */
  scope?: string;
  /** The GitHub account, for `github_api`. */
  account?: string;
  expiresAt: string;
  instructions: string;
};

/**
 * What `github_api` returns instead of calling GitHub when the call is
 * destructive and not confirmed yet. The director chat shows it as a card
 * with a Confirm button that sends `confirm <code>`.
 */
export type GitHubApiConfirmationRequest = ToolConfirmationRequest & {
  account: string;
};

/** What a knowledge write returns while it waits for the user's confirmation. */
export type KnowledgeConfirmationRequest = ToolConfirmationRequest;
