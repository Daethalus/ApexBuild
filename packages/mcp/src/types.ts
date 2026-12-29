// The Apex API shapes the MCP server reads. Most come from `@apex/protocol`,
// the contract the server and its clients share; the rest are small types
// whose home module belongs to the server, so they are restated here (this
// package never imports server code).
import type { AgentDefinition, RuntimeInfo } from "@apex/protocol/agents";
import type {
  GitHubAppInstallation,
  GitHubAppResponse,
  GitHubAppSummary,
  Repository,
} from "@apex/protocol/git";
import type {
  AccountSession,
  AccountSessionDetail,
  AccountSessionsResponse,
  SessionDetail,
  SessionProgress,
  SessionProgressEvent,
  SessionProgressTool,
  SessionSummary,
  SessionTestOutcome,
} from "@apex/protocol/sessions";
import type {
  CreateTaskResponse,
  Task,
  TaskActivity,
  TaskLabel,
  TaskLabelColor,
  TaskDetailResponse as ProtocolTaskDetailResponse,
  UpdateTaskResponse as ProtocolUpdateTaskResponse,
} from "@apex/protocol/tasks";
import type {
  CreateWorkflowRequest,
  UpdateWorkflowRequest,
  WorkflowDetail,
  WorkflowGraph,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowSummary,
  WorkflowTriggerConfig,
  WorkflowWebhookSecret,
} from "@apex/protocol/workflows";

export type {
  AgentDefinition,
  CreateWorkflowRequest,
  GitHubAppInstallation,
  GitHubAppResponse,
  GitHubAppSummary,
  Repository,
  RuntimeInfo,
  SessionDetail,
  SessionProgress,
  SessionProgressEvent,
  SessionProgressTool,
  SessionSummary,
  SessionTestOutcome,
  Task,
  TaskActivity,
  TaskLabel,
  TaskLabelColor,
  UpdateWorkflowRequest,
  WorkflowDetail,
  WorkflowGraph,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowSummary,
  WorkflowTriggerConfig,
  WorkflowWebhookSecret,
};

export const TASK_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const AGENT_ROLES = ["manager", "worker"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** A workspace the key's account can open, as `GET /api/workspaces` lists it. */
export type Workspace = {
  id: string;
  name: string;
  /** The URL segment every workspace-scoped call names. */
  slug: string;
  description: string;
  /** The account's role in the workspace's organization. */
  role: "admin" | "member";
  /** The organization that owns it. Absent from an older server. */
  organization?: { id: string; name: string } | null;
  autoMerge: boolean;
  /** Merges wait for GitHub Actions. Absent from an older server. */
  waitForCi?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type WorkspacesResponse = { workspaces: Workspace[] };

/** Someone who can open a workspace: who tasks are assigned to and workflows run as. */
export type WorkspaceMember = {
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: "admin" | "member";
  joinedAt: string;
};
export type WorkspaceMembersResponse = { members: WorkspaceMember[] };

/** The account a key belongs to (`GET /api/auth/me`). */
export type AuthUser = {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  hasPassword: boolean;
  providers: string[];
  serverAdmin: boolean;
};

export type AuthMeResponse = { user: AuthUser };

export type AgentsResponse = { agents: AgentDefinition[] };
export type AgentResponse = { agent: AgentDefinition };
export type RuntimesResponse = { runtimes: RuntimeInfo[] };

/** `GET /api/sessions`. */
export type SessionsResponse = AccountSessionsResponse;
export type SessionResponse = { session: AccountSessionDetail };
/** `GET /api/sessions/:id/progress`. */
export type SessionProgressResponse = { progress: SessionProgress };
/** `POST /api/sessions` answers with the new session. */
export type CreateSessionResponse = { session: AccountSession };

export type RunStatus = "queued" | "running" | "completed" | "cancelled" | "failed";
export type RunInfo = {
  id: string;
  status: RunStatus;
  error?: string;
  agentId?: string;
  trigger?: string;
};
export type StartRunResponse = {
  /** The run the message started; null when it queued behind a run in progress. */
  run: RunInfo | null;
  /** Where the message waits, when it didn't start a run. */
  queued?: { messageId: string; text: string };
};

export type TasksResponse = { tasks: Task[] };
export type TaskLabelsResponse = { labels: TaskLabel[] };
/** With the task's session, when a manager was started on it. */
export type TaskDetailResponse = ProtocolTaskDetailResponse;
/** `start`: what assigning a manager started. */
export type TaskResponse = CreateTaskResponse;
export type UpdateTaskResponse = ProtocolUpdateTaskResponse;
export type TaskCommentResponse = { comment: TaskActivity };

export type RepositoriesResponse = { repositories: Repository[] };

export type WorkflowsResponse = { workflows: WorkflowSummary[] };
export type WorkflowResponse = { workflow: WorkflowDetail };
export type WorkflowRunsResponse = { runs: WorkflowRunSummary[] };
export type WorkflowRunResponse = { run: WorkflowRunDetail };
export type WorkflowRunStartResponse = { run: WorkflowRunSummary };

// Server settings: registration invite links and the server's accounts. These
// shapes live in the server, which this package can't import.
export type RegistrationInvite = {
  id: string;
  createdAt: string;
  expiresAt: string;
  createdBy: { name: string; email: string } | null;
};

export type RegistrationInvitesResponse = {
  /** Whether public registration is open on this server. */
  registrationOpen: boolean;
  invites: RegistrationInvite[];
};

export type CreateRegistrationInviteResponse = {
  invite: RegistrationInvite;
  /** Returned once; only its hash is stored. */
  token: string;
};

export type ServerUser = {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  serverAdmin: boolean;
  createdAt: string;
  workspaceCount: number;
  hasPassword: boolean;
  providers: string[];
};

export type ServerUsersResponse = { users: ServerUser[] };
export type UpdateServerUserResponse = { user: ServerUser };
export type DeleteServerUserResponse = {
  deletedWorkspaces: string[];
  promotedAdmins: { organization: string; user: string }[];
};

/** `DELETE /api/github-app`. */
export type DeleteGitHubAppResponse = { connections: number };

export type InboxItem = {
  id: string;
  kind: string;
  title: string;
  from: string;
  preview: string;
  body: string;
  when: string;
  unread: boolean;
  workspace: { id: string; name: string; slug: string };
  sessionId?: string;
  actions?: string[];
};

export type InboxResponse = { items: InboxItem[]; unread: number; counts: Record<string, number> };
export type InboxItemResponse = { item: InboxItem };

export type UploadFileResponse = {
  file: { id: string; name: string; size: number; contentType: string };
};
