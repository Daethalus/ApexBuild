// The Apex REST API, as the MCP server uses it. Every call authenticates with
// the personal API key (`Authorization: Bearer apex_...`), so the API answers
// with exactly what the key's user can do in the app.
import type { CreateAgentRequest, UpdateAgentRequest } from "@apex/protocol/agents";
import type { DirectorResponse, UpdateDirectorRequest } from "@apex/protocol/director";
import type {
  EnvironmentVariable,
  EnvironmentVariablesInfo,
  EnvironmentVariableResponse,
  SetEnvironmentVariableRequest,
} from "@apex/protocol/env-vars";
import type { CreateRepositoryInput, UpdateRepositoryInput } from "@apex/protocol/git";
import type {
  CreateKnowledgeRequest,
  KnowledgeArticle,
  KnowledgeArticleResponse,
  KnowledgeListResponse,
  KnowledgeSearchResponse,
  UpdateKnowledgeRequest,
} from "@apex/protocol/knowledge";
import type { ModelUsageList } from "@apex/protocol/model-usage";
import type { ChatRequest } from "@apex/protocol/sessions";

import type {
  AgentResponse,
  AgentsResponse,
  AgentRole,
  AuthMeResponse,
  CreateRegistrationInviteResponse,
  CreateSessionResponse,
  CreateWorkflowRequest,
  DeleteGitHubAppResponse,
  DeleteServerUserResponse,
  GitHubAppResponse,
  InboxItemResponse,
  InboxResponse,
  RegistrationInvitesResponse,
  RepositoriesResponse,
  Repository,
  RuntimesResponse,
  ServerUser,
  ServerUsersResponse,
  SessionProgressResponse,
  SessionResponse,
  SessionsResponse,
  StartRunResponse,
  Task,
  TaskCommentResponse,
  TaskDetailResponse,
  TaskLabel,
  TaskLabelColor,
  TaskLabelsResponse,
  TaskPriority,
  TaskResponse,
  TasksResponse,
  TaskStatus,
  UpdateServerUserResponse,
  UpdateTaskResponse,
  UpdateWorkflowRequest,
  UploadFileResponse,
  WorkflowResponse,
  WorkflowRunResponse,
  WorkflowRunStartResponse,
  WorkflowRunsResponse,
  WorkflowsResponse,
  WorkflowWebhookSecret,
  Workspace,
  WorkspaceMember,
  WorkspaceMembersResponse,
  WorkspacesResponse,
} from "./types.ts";

/** An error the API answered with, or a request that never got there (status 0). */
export class ApexApiError extends Error {
  readonly status: number;
  readonly body?: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "ApexApiError";
    this.status = status;
    this.body = body;
  }
}

/** A problem with what the tool was asked to do, before the API is involved. */
export class ApexInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApexInputError";
  }
}

type Query = Record<string, string | number | boolean | null | undefined>;

type RequestOptions = {
  method?: string;
  body?: unknown;
  query?: Query;
  /** Raw request body, for uploads; mutually exclusive with `body`. */
  bytes?: Uint8Array;
  contentType?: string;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 30_000;

const trimBase = (url: string) => url.replace(/\/+$/, "");

const workspacePath = (workspace: string, path = "") =>
  `/workspaces/${encodeURIComponent(workspace)}${path}`;

const segment = (value: string) => encodeURIComponent(value);

export class ApexClient {
  readonly baseUrl: string;
  readonly token: string | null;

  constructor(baseUrl: string, token: string | null) {
    this.baseUrl = trimBase(baseUrl);
    this.token = token;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}/api${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const headers = new Headers({ accept: "application/json" });
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    let body: string | Uint8Array | undefined;
    if (options.bytes) {
      body = options.bytes;
      if (options.contentType) headers.set("content-type", options.contentType);
    } else if (options.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: options.method ?? (body ? "POST" : "GET"),
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      const reason =
        error instanceof Error && error.name === "TimeoutError"
          ? "the request timed out"
          : error instanceof Error
            ? error.message
            : String(error);
      throw new ApexApiError(
        0,
        `Could not reach Apex at ${this.baseUrl} (${reason}). Check APEX_URL and that the app is running.`
      );
    }

    if (!response.ok) {
      const contentType = response.headers.get("content-type") ?? "";
      let payload: unknown = null;
      let message = `${response.status} ${response.statusText}`;
      if (contentType.includes("application/json")) {
        payload = await response.json().catch(() => null);
        const apiMessage = (payload as { error?: unknown } | null)?.error;
        if (typeof apiMessage === "string" && apiMessage) message = apiMessage;
      } else {
        const text = await response.text().catch(() => "");
        if (text) message = text.slice(0, 500);
      }
      if (response.status === 401 && !this.token) {
        message = "No API key was sent. Set APEX_API_KEY or the Authorization header.";
      }
      throw new ApexApiError(response.status, message, payload);
    }

    if (response.status === 204) return undefined as T;
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) return (await response.json()) as T;
    return (await response.text()) as T;
  }

  // Account and workspaces -------------------------------------------------

  async me(): Promise<AuthMeResponse> {
    return this.request("/auth/me");
  }

  /** Whether the OAuth access token this client carries is still good for a new request. */
  async accessTokenValid(): Promise<boolean> {
    try {
      await this.request("/oauth/check");
      return true;
    } catch (error) {
      if (error instanceof ApexApiError && error.status === 401) return false;
      throw error;
    }
  }

  async workspaces(): Promise<Workspace[]> {
    const data = await this.request<WorkspacesResponse>("/workspaces");
    return data.workspaces;
  }

  /** The workspace's members: who tasks can be assigned to. */
  async members(workspace: string): Promise<WorkspaceMember[]> {
    return (await this.request<WorkspaceMembersResponse>(workspacePath(workspace, "/members"))).members;
  }

  // Sessions ---------------------------------------------------------------

  async sessions(workspace: string): Promise<SessionsResponse["sessions"]> {
    return (await this.request<SessionsResponse>(workspacePath(workspace, "/sessions"))).sessions;
  }

  async archivedSessions(workspace: string): Promise<SessionsResponse["sessions"]> {
    return (
      await this.request<SessionsResponse>(workspacePath(workspace, "/sessions/archived"))
    ).sessions;
  }

  async session(workspace: string, sessionId: string): Promise<SessionResponse["session"]> {
    return (
      await this.request<SessionResponse>(
        workspacePath(workspace, `/sessions/${segment(sessionId)}`)
      )
    ).session;
  }

  /** A session's lightweight progress view (last tool calls, counts, since cursor). */
  async sessionProgress(
    workspace: string,
    sessionId: string,
    options: { limit?: number; since?: string } = {}
  ): Promise<SessionProgressResponse["progress"]> {
    return (
      await this.request<SessionProgressResponse>(
        workspacePath(workspace, `/sessions/${segment(sessionId)}/progress`),
        { query: { limit: options.limit, since: options.since } }
      )
    ).progress;
  }

  async createSession(
    workspace: string,
    input: { title?: string } = {}
  ): Promise<CreateSessionResponse["session"]> {
    return (
      await this.request<CreateSessionResponse>(workspacePath(workspace, "/sessions"), {
        method: "POST",
        body: input,
      })
    ).session;
  }

  async startRun(
    workspace: string,
    sessionId: string,
    input: ChatRequest
  ): Promise<StartRunResponse> {
    return this.request<StartRunResponse>(
      workspacePath(workspace, `/sessions/${segment(sessionId)}/runs`),
      { method: "POST", body: input, timeoutMs: 60_000 }
    );
  }

  async stopSession(workspace: string, sessionId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/sessions/${segment(sessionId)}/stop`), {
      method: "POST",
    });
  }

  async archiveSession(workspace: string, sessionId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/sessions/${segment(sessionId)}/archive`), {
      method: "POST",
    });
  }

  async unarchiveSession(workspace: string, sessionId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/sessions/${segment(sessionId)}/archive`), {
      method: "DELETE",
    });
  }

  async deleteSession(workspace: string, sessionId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/sessions/${segment(sessionId)}`), {
      method: "DELETE",
    });
  }

  async uploadSessionFile(
    workspace: string,
    sessionId: string,
    file: { name: string; bytes: Uint8Array; contentType?: string }
  ): Promise<UploadFileResponse["file"]> {
    return (
      await this.request<UploadFileResponse>(
        workspacePath(workspace, `/sessions/${segment(sessionId)}/files`),
        {
          method: "POST",
          query: { name: file.name },
          bytes: file.bytes,
          contentType: file.contentType ?? "application/octet-stream",
          timeoutMs: 120_000,
        }
      )
    ).file;
  }

  async chatOptions(workspace: string): Promise<{
    managers: { id: string; name: string }[];
    files: { maxBytes: number; maxPerMessage: number };
  }> {
    return this.request(workspacePath(workspace, "/chat/options"));
  }

  // Knowledge base ------------------------------

  /** Every article, without bodies: the workspace's and ApexBuild's. */
  async knowledge(workspace: string): Promise<KnowledgeListResponse> {
    return this.request(workspacePath(workspace, "/knowledge"));
  }

  /** The search agents run, ranked the same way. */
  async searchKnowledge(workspace: string, query: string, limit?: number): Promise<KnowledgeSearchResponse> {
    return this.request(workspacePath(workspace, "/knowledge"), { query: { query, limit } });
  }

  async knowledgeArticle(workspace: string, slug: string): Promise<KnowledgeArticle> {
    return (
      await this.request<KnowledgeArticleResponse>(workspacePath(workspace, `/knowledge/${segment(slug)}`))
    ).article;
  }

  async createKnowledgeArticle(workspace: string, input: CreateKnowledgeRequest): Promise<KnowledgeArticle> {
    return (
      await this.request<KnowledgeArticleResponse>(workspacePath(workspace, "/knowledge"), {
        method: "POST",
        body: input,
      })
    ).article;
  }

  /** A stale `updatedAt` answers 409; the error's payload holds the current article. */
  async updateKnowledgeArticle(
    workspace: string,
    slug: string,
    input: UpdateKnowledgeRequest
  ): Promise<KnowledgeArticle> {
    return (
      await this.request<KnowledgeArticleResponse>(workspacePath(workspace, `/knowledge/${segment(slug)}`), {
        method: "PATCH",
        body: input,
      })
    ).article;
  }

  async deleteKnowledgeArticle(workspace: string, slug: string): Promise<void> {
    await this.request(workspacePath(workspace, `/knowledge/${segment(slug)}`), { method: "DELETE" });
  }

  // Tasks ------------------------------------------------------------------

  async tasks(
    workspace: string,
    options: { archived?: "exclude" | "include" | "only" } = {}
  ): Promise<Task[]> {
    const archived = options.archived ?? "exclude";
    const query = archived === "exclude" ? "" : `?archived=${archived}`;
    return (await this.request<TasksResponse>(workspacePath(workspace, `/tasks${query}`))).tasks;
  }

  async task(workspace: string, taskId: string): Promise<TaskDetailResponse> {
    return this.request(workspacePath(workspace, `/tasks/${segment(taskId)}`));
  }

  async createTask(
    workspace: string,
    input: {
      title: string;
      description?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      assigneeId?: string | null;
      labelIds?: string[];
      startSession?: boolean;
    }
  ): Promise<TaskResponse> {
    return this.request<TaskResponse>(workspacePath(workspace, "/tasks"), {
      method: "POST",
      body: input,
    });
  }

  async updateTask(
    workspace: string,
    taskId: string,
    input: {
      title?: string;
      description?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      assigneeId?: string | null;
      labelIds?: string[];
      addLabelIds?: string[];
      removeLabelIds?: string[];
      archived?: boolean;
      startSession?: boolean;
    }
  ): Promise<UpdateTaskResponse> {
    return this.request(workspacePath(workspace, `/tasks/${segment(taskId)}`), {
      method: "PATCH",
      body: input,
    });
  }

  async deleteTask(workspace: string, taskId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/tasks/${segment(taskId)}`), {
      method: "DELETE",
    });
  }

  /** The workspace's task labels, by name. */
  async taskLabels(workspace: string): Promise<TaskLabel[]> {
    return (await this.request<TaskLabelsResponse>(workspacePath(workspace, "/tasks/labels"))).labels;
  }

  async createTaskLabel(
    workspace: string,
    input: { name: string; color?: TaskLabelColor; description?: string }
  ): Promise<TaskLabel> {
    return (
      await this.request<{ label: TaskLabel }>(workspacePath(workspace, "/tasks/labels"), {
        method: "POST",
        body: input,
      })
    ).label;
  }

  async commentOnTask(workspace: string, taskId: string, body: string): Promise<TaskCommentResponse["comment"]> {
    return (
      await this.request<TaskCommentResponse>(
        workspacePath(workspace, `/tasks/${segment(taskId)}/comments`),
        { method: "POST", body: { body } }
      )
    ).comment;
  }

  // Environment variables -------------------

  /** The workspace's environment variables: names and metadata only, never values. */
  async environmentVariables(workspace: string): Promise<EnvironmentVariablesInfo> {
    return this.request(workspacePath(workspace, "/environment-variables"));
  }

  /** Add or replace one variable (workspace admins). The answer never carries the value. */
  async setEnvironmentVariable(
    workspace: string,
    name: string,
    value: string
  ): Promise<EnvironmentVariable> {
    return (
      await this.request<EnvironmentVariableResponse>(
        workspacePath(workspace, `/environment-variables/${segment(name)}`),
        { method: "PUT", body: { value } satisfies SetEnvironmentVariableRequest }
      )
    ).variable;
  }

  /** Remove one variable (workspace admins). */
  async deleteEnvironmentVariable(workspace: string, name: string): Promise<void> {
    await this.request(workspacePath(workspace, `/environment-variables/${segment(name)}`), {
      method: "DELETE",
    });
  }

  // Agents and runtimes ----------------------------------------------------

  /** Your agents in the workspace: agents belong to people, so another member's aren't listed. */
  async agents(workspace: string, role?: AgentRole): Promise<AgentsResponse["agents"]> {
    return (
      await this.request<AgentsResponse>(workspacePath(workspace, "/agents"), {
        query: role ? { role } : undefined,
      })
    ).agents;
  }

  async agent(workspace: string, agentId: string): Promise<AgentResponse["agent"]> {
    return (
      await this.request<AgentResponse>(
        workspacePath(workspace, `/agents/${segment(agentId)}`)
      )
    ).agent;
  }

  /** Register one of your agents in the workspace; it runs with your account model secrets. */
  async createAgent(
    workspace: string,
    input: CreateAgentRequest
  ): Promise<AgentResponse["agent"]> {
    return (
      await this.request<AgentResponse>(workspacePath(workspace, "/agents"), {
        method: "POST",
        body: input,
      })
    ).agent;
  }

  /** One of your agents; `input` holds just the fields to change. */
  async updateAgent(
    workspace: string,
    agentId: string,
    input: UpdateAgentRequest
  ): Promise<AgentResponse["agent"]> {
    return (
      await this.request<AgentResponse>(workspacePath(workspace, `/agents/${segment(agentId)}`), {
        method: "PATCH",
        body: input,
      })
    ).agent;
  }

  /** Delete one of your agents; runs already started keep their configuration. */
  async deleteAgent(workspace: string, agentId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/agents/${segment(agentId)}`), {
      method: "DELETE",
    });
  }

  async runtimes(): Promise<RuntimesResponse["runtimes"]> {
    return (await this.request<RuntimesResponse>("/runtimes")).runtimes;
  }

  // Model usage (the sidebar's plan limits) ---------------------------------

  /**
   * The key user's plan usage, read with their own model secrets from their
   * account through the same route the sidebar uses. Cached answers come back
   * immediately; `refresh` asks the providers again, still reusing very recent
   * answers.
   */
  async modelUsage(options: { refresh?: boolean } = {}): Promise<ModelUsageList> {
    return this.request<ModelUsageList>("/account/model-usage", {
      query: options.refresh ? { refresh: 1 } : undefined,
    });
  }

  // Director (account-level) ------------------------------------------------

  /** The key user's director, created with defaults on first read. */
  async director(): Promise<DirectorResponse["director"]> {
    return (await this.request<DirectorResponse>("/director")).director;
  }

  /** Change the key user's director; `input` holds just the fields to change. */
  async updateDirector(input: UpdateDirectorRequest): Promise<DirectorResponse["director"]> {
    return (
      await this.request<DirectorResponse>("/director", {
        method: "PATCH",
        body: input,
      })
    ).director;
  }

  // Workflows --------------------------------------------------------------

  async workflows(workspace: string): Promise<WorkflowsResponse["workflows"]> {
    return (await this.request<WorkflowsResponse>(workspacePath(workspace, "/workflows")))
      .workflows;
  }

  async workflow(workspace: string, workflowId: string): Promise<WorkflowResponse["workflow"]> {
    return (
      await this.request<WorkflowResponse>(
        workspacePath(workspace, `/workflows/${segment(workflowId)}`)
      )
    ).workflow;
  }

  async workflowRuns(workspace: string, workflowId: string): Promise<WorkflowRunsResponse["runs"]> {
    return (
      await this.request<WorkflowRunsResponse>(
        workspacePath(workspace, `/workflows/${segment(workflowId)}/runs`)
      )
    ).runs;
  }

  async runWorkflow(workspace: string, workflowId: string): Promise<WorkflowRunStartResponse["run"]> {
    return (
      await this.request<WorkflowRunStartResponse>(
        workspacePath(workspace, `/workflows/${segment(workflowId)}/runs`),
        { method: "POST" }
      )
    ).run;
  }

  async workflowRun(
    workspace: string,
    workflowId: string,
    runId: string,
    afterLog?: number
  ): Promise<WorkflowRunResponse["run"]> {
    return (
      await this.request<WorkflowRunResponse>(
        workspacePath(workspace, `/workflows/${segment(workflowId)}/runs/${segment(runId)}`),
        { query: afterLog === undefined ? undefined : { afterLog } }
      )
    ).run;
  }

  async cancelWorkflowRun(
    workspace: string,
    workflowId: string,
    runId: string
  ): Promise<WorkflowRunStartResponse["run"]> {
    return (
      await this.request<WorkflowRunStartResponse>(
        workspacePath(
          workspace,
          `/workflows/${segment(workflowId)}/runs/${segment(runId)}/cancel`
        ),
        { method: "POST" }
      )
    ).run;
  }

  // Workflow settings (admins). --------------------------------------------

  async createWorkflow(
    workspace: string,
    input: CreateWorkflowRequest
  ): Promise<WorkflowResponse["workflow"]> {
    return (
      await this.request<WorkflowResponse>(workspacePath(workspace, "/workflows"), {
        method: "POST",
        body: input,
      })
    ).workflow;
  }

  async updateWorkflow(
    workspace: string,
    workflowId: string,
    input: UpdateWorkflowRequest
  ): Promise<WorkflowResponse["workflow"]> {
    return (
      await this.request<WorkflowResponse>(
        workspacePath(workspace, `/workflows/${segment(workflowId)}`),
        { method: "PATCH", body: input }
      )
    ).workflow;
  }

  async deleteWorkflow(workspace: string, workflowId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/workflows/${segment(workflowId)}`), {
      method: "DELETE",
    });
  }

  /** Create or replace the webhook secret. The secret is returned only here. */
  async rotateWorkflowWebhook(
    workspace: string,
    workflowId: string
  ): Promise<WorkflowWebhookSecret> {
    return (
      await this.request<{ webhook: WorkflowWebhookSecret }>(
        workspacePath(workspace, `/workflows/${segment(workflowId)}/webhook`),
        { method: "POST" }
      )
    ).webhook;
  }

  async revokeWorkflowWebhook(workspace: string, workflowId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/workflows/${segment(workflowId)}/webhook`), {
      method: "DELETE",
    });
  }

  // Server settings (server admins). ---------------------------------------

  async registrationInvites(): Promise<RegistrationInvitesResponse> {
    return this.request<RegistrationInvitesResponse>("/registration/invites");
  }

  async createRegistrationInvite(
    expiresInDays?: number
  ): Promise<CreateRegistrationInviteResponse> {
    return this.request<CreateRegistrationInviteResponse>("/registration/invites", {
      method: "POST",
      body: expiresInDays === undefined ? {} : { expiresInDays },
    });
  }

  async revokeRegistrationInvite(inviteId: string): Promise<void> {
    await this.request(`/registration/invites/${segment(inviteId)}`, { method: "DELETE" });
  }

  async serverUsers(): Promise<ServerUser[]> {
    return (await this.request<ServerUsersResponse>("/users")).users;
  }

  async setServerAdmin(userId: string, serverAdmin: boolean): Promise<ServerUser> {
    return (
      await this.request<UpdateServerUserResponse>(`/users/${segment(userId)}`, {
        method: "PATCH",
        body: { serverAdmin },
      })
    ).user;
  }

  async deleteServerUser(userId: string): Promise<DeleteServerUserResponse> {
    return this.request<DeleteServerUserResponse>(`/users/${segment(userId)}`, {
      method: "DELETE",
    });
  }

  async githubApp(installations = false): Promise<GitHubAppResponse> {
    return this.request<GitHubAppResponse>("/github-app", {
      query: installations ? { installations: 1 } : undefined,
    });
  }

  async deleteGitHubApp(): Promise<DeleteGitHubAppResponse> {
    return this.request<DeleteGitHubAppResponse>("/github-app", { method: "DELETE" });
  }

  // Inbox and repositories -------------------------------------------------

  async inbox(workspace: string): Promise<InboxResponse> {
    return this.request(workspacePath(workspace, "/inbox"));
  }

  async markInboxRead(workspace: string): Promise<number> {
    const data = await this.request<{ marked: number }>(workspacePath(workspace, "/inbox"), {
      method: "PATCH",
      body: { action: "read-all" },
    });
    return data.marked;
  }

  async setInboxItemRead(workspace: string, itemId: string, unread: boolean): Promise<InboxItemResponse["item"]> {
    return (
      await this.request<InboxItemResponse>(
        workspacePath(workspace, `/inbox/${segment(itemId)}`),
        { method: "PATCH", body: { unread } }
      )
    ).item;
  }

  async archiveInboxItem(workspace: string, itemId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/inbox/${segment(itemId)}`), {
      method: "DELETE",
    });
  }

  /** Archive every item in the user's inbox; answers how many left. */
  async archiveAllInbox(workspace: string): Promise<number> {
    const data = await this.request<{ archived: number }>(workspacePath(workspace, "/inbox"), {
      method: "PATCH",
      body: { action: "archive-all" },
    });
    return data.archived;
  }

  async repositories(workspace: string): Promise<RepositoriesResponse["repositories"]> {
    return (
      await this.request<RepositoriesResponse>(workspacePath(workspace, "/repositories"))
    ).repositories;
  }

  /** Add a repository to the workspace (admins). It is checked on its host first. */
  async createRepository(workspace: string, input: CreateRepositoryInput): Promise<Repository> {
    return (
      await this.request<{ repository: Repository }>(workspacePath(workspace, "/repositories"), {
        method: "POST",
        body: input,
      })
    ).repository;
  }

  /** Change a repository's settings (admins). */
  async updateRepository(
    workspace: string,
    repositoryId: string,
    input: UpdateRepositoryInput
  ): Promise<Repository> {
    return (
      await this.request<{ repository: Repository }>(
        workspacePath(workspace, `/repositories/${segment(repositoryId)}`),
        { method: "PATCH", body: input }
      )
    ).repository;
  }

  /** Remove a repository from the workspace (admins). Branches on the host stay. */
  async deleteRepository(workspace: string, repositoryId: string): Promise<void> {
    await this.request(workspacePath(workspace, `/repositories/${segment(repositoryId)}`), {
      method: "DELETE",
    });
  }
}
