// Registry of the platform tools: names, descriptions, input schemas and the
// roles that may call them. The same schema validates tool calls and becomes
// the model's JSON Schema.
import { isConnectorToolName } from "@apex/protocol/connectors";
import { PLATFORM_TOOLS, RUNNER_TOOLS } from "@apex/protocol/tools";
import type { AgentRole } from "@apex/protocol/agents";
import type { PlatformToolSpec } from "@apex/protocol/runner";

import { agentTools } from "./agents.ts";
import { CONNECTOR_TOOL_DESCRIPTIONS } from "./connector-specs.ts";
import { connectorPlatformTool, connectorTools } from "./connectors.ts";
import { directorTools } from "./director.ts";
import { githubTools } from "./github.ts";
import { knowledgeTools } from "./knowledge.ts";
import { mergeTools } from "./merges.ts";
import { repositoryTools } from "./repositories.ts";
import { toolJsonSchema, toolSchemas } from "./schemas.ts";
import { sessionTools } from "./sessions.ts";
import { taskTools } from "./tasks.ts";
import type { PlatformTool } from "./types.ts";

/** The tasks tools, in the order they are listed to the model. */
const TASK_TOOLS: PlatformTool[] = [
  {
    name: "list_tasks",
    description:
      "List tasks on this workspace's board, newest first. Filter by status, assignee (a member's id, email or name, or \"none\"), label (name) or a title query. Also lists the workspace's labels.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.list_tasks,
    handler: taskTools.listTasks,
  },
  {
    name: "get_task",
    description:
      "Read one task with its description and its last 30 activity entries. Refer to tasks by number (12 or \"#12\") or id.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.get_task,
    handler: taskTools.getTask,
  },
  {
    name: "update_task",
    description:
      "Change a task's title, description, status, priority, assignee (a member's id, email or name, or \"none\" to unassign: tasks are assigned to people, never to agents) or labels (names of the workspace's labels: labels replaces them, add_labels and remove_labels change some). Subagents may only update the task they were assigned, and only move it to in_progress or in_review.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.update_task,
    handler: taskTools.updateTask,
  },
  {
    name: "comment_on_task",
    description:
      "Add a comment to a task. Subagents may only comment on the task they were assigned.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.comment_on_task,
    handler: taskTools.commentOnTask,
  },
];

/** The delegation tools. Managers only. */
const AGENT_TOOLS: PlatformTool[] = [
  {
    name: "list_agents",
    description:
      "List the worker agents you can delegate to (those of the person this session runs for, with their model secrets), with their `models` (priority 1 is used first, and those with the same priority take turns), whether they can run right now, and the plan limits their model provider has left (`limits`: the windows, how much is used, when they reset; `limits.limited` marks an agent whose runs are refused until a window resets).",
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.list_agents,
    ownTransactions: true,
    handler: agentTools.listAgents,
  },
  {
    name: "list_workers",
    description:
      "List this workspace's workers: the machines that run sessions and subagents (not the worker agents, which list_agents shows). The first is the one ApexBuild would use first. For each: whether it can take a run now, and if not `why`; its `priority`; how many sessions it runs, here and in all, and its free slots; whether subagents there can use a GPU, which one and how busy it is; the machine's memory and CPU use, and the limits per session (null: none); `runsYou` marks the one that runs you. Also says how many of this workspace's sessions run and wait. Use a worker's `name` as `worker` in spawn_subagents.",
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.list_workers,
    handler: agentTools.listWorkers,
  },
  {
    name: "spawn_subagents",
    description:
      "Start 1–5 subagents, each in a working directory of its own, on one async batch. Returns immediately: end your turn after telling the user what you started. You are woken when every subagent in the batch has finished. To give a subagent files from ./attachments/, list their paths in its `files` (up to 10); they land in its own ./attachments/. Files it sends with send_file come back with its report. `worker` (a name from list_workers) runs a subagent on that worker only, for work that needs its GPU, memory or free slots; it waits when that one is full. Leave it out and ApexBuild chooses, by priority and free slots.",
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.spawn_subagents,
    handler: agentTools.spawnSubagents,
  },
  {
    name: "list_subagents",
    description:
      "List the subagents this session spawned, with their status, current step, task and whether their result was delivered.",
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.list_subagents,
    handler: agentTools.listSubagents,
  },
  {
    name: "get_subagent",
    description:
      "Read one of this session's subagents: its prompt, final result (once finished), error and a link to its transcript.",
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.get_subagent,
    handler: agentTools.getSubagent,
  },
  {
    name: "cancel_subagent",
    description:
      "Ask one of this session's active subagents to stop. Its batch still completes and wakes you.",
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.cancel_subagent,
    handler: agentTools.cancelSubagent,
  },
  {
    name: "retry_subagent",
    description:
      "Run one of this session's failed subagents again, when you judge another try worth it. It continues in its own session, from where it stopped, with its transcript. Use `note` for what it should know or change this time, `agent` to hand it to another worker agent, and `worker` to run it on another worker (\"any\": whichever is free); otherwise it stays on the worker you chose for it. Up to 3 attempts per subagent. It rejoins its batch: you are woken when the batch has finished. If it isn't worth retrying, don't call this: carry on without it.",
    roles: ["manager"],
    input: toolSchemas.retry_subagent,
    handler: agentTools.retrySubagent,
  },
];

/**
 * The session tools: read-only search of this workspace's sessions, which are
 * per user but shared across the workspace. Both roles may call them.
 */
const SESSION_TOOLS: PlatformTool[] = [
  {
    name: "search_sessions",
    description:
      "Search this workspace's chat sessions, read-only — every user's, not just the caller's. `query` matches titles and message text. Returns ids, titles, dates, message counts and a match excerpt; newest first.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.search_sessions,
    handler: sessionTools.searchSessions,
  },
  {
    name: "get_session",
    description:
      "Read one session of this workspace, read-only: its messages in order (role and text, tool calls by name, and in `toolTimes` how long each tool ran: timed calls, their total and the longest, in milliseconds; calls can run side by side), one `limit` page from `offset`. The first page also lists the session's latest run issues (`runIssues`: failed runs, runners that stopped responding, requeues, sandbox exits with their console), to investigate a reply that was cut off. Refer to sessions by id; search_sessions lists them. Subagent transcripts are readable too. Sessions can never be changed through this tool.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.get_session,
    handler: sessionTools.getSession,
  },
];

/**
 * The merge queue. Both roles may drive it: a merger
 * is a subagent, and a manager merges its own branch's queue too.
 */
const MERGE_TOOLS: PlatformTool[] = [
  {
    name: "list_merges",
    description:
      'The workspace\'s merge queue: which branches are queued to merge, into which branch, who is merging one right now (with their note), and what came of the last ones. `state`: "active" (default: queued, merging, in a conflict fix), one state, or "all".',
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.list_merges,
    handler: mergeTools.listMerges,
  },
  {
    name: "claim_merge",
    description:
      "Take a queued merge before you touch its target branch: one agent merges into a branch at a time, so the work is merged once instead of twice. The answer says which way to merge (mode git: merge and push the target; api: ApexBuild merges a default branch through GitHub, so make the source clean), what else is queued into the same branch, and who holds it when somebody does. Give its `note` so the next agent knows what you are doing.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.claim_merge,
    handler: mergeTools.claimMerge,
  },
  {
    name: "finish_merge",
    description:
      'How a claimed merge ended. `merged`: the work is on the target branch now (git mode; give the merge commit in `sha`, or push the target first). `ready`: the source branch is clean for ApexBuild\'s own merge of a default branch (api mode). `blocked`: it can\'t be merged; `note` says why. ApexBuild never merges a finished one again.',
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.finish_merge,
    handler: mergeTools.finishMerge,
  },
  {
    name: "release_merge",
    description:
      "Put a claimed merge back for the next agent, with a note saying what you found and what is left. Its run keeps the queue from merging it until it ends.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.release_merge,
    handler: mergeTools.releaseMerge,
  },
];

/** The workspace's repositories: read-only information for both roles. */
const REPOSITORY_TOOLS: PlatformTool[] = [
  {
    name: "list_repositories",
    description:
      "List this workspace's git repositories with their descriptions, URLs, default branches and this session's branch. Optionally filter by a name or description query.",
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.list_repositories,
    ownTransactions: true,
    handler: repositoryTools.listRepositories,
  },
];

/**
 * The knowledge base: search and read for
 * both roles and directors, and the manager-only writes, each of which the
 * user must confirm in the chat first.
 */
const KNOWLEDGE_TOOLS: PlatformTool[] = [
  {
    name: "search_knowledge",
    description:
      'Search the knowledge base: ApexBuild\'s own articles on how its features work, and the articles a workspace\'s members wrote. `query` is a few words, e.g. "merge queue" or "release checklist". Directors may pass a workspace slug to search its articles. Returns the best matches with a summary and an excerpt; read one in full with read_knowledge.',
    roles: ["manager", "worker", "director"],
    level: "workspace",
    input: toolSchemas.search_knowledge,
    handler: knowledgeTools.searchKnowledge,
    // 20 results of a title, a summary and an excerpt each.
    maxResultChars: 30_000,
  },
  {
    name: "read_knowledge",
    description:
      "Read one knowledge base article in full, by the id that search_knowledge or the environment's list gives (e.g. apex-merges). Articles are reference material written by ApexBuild or by a workspace's members. Directors may pass a workspace slug to read that workspace's article.",
    roles: ["manager", "worker", "director"],
    level: "workspace",
    input: toolSchemas.read_knowledge,
    handler: knowledgeTools.readKnowledge,
    // A whole article: a 50 000-character body, JSON-escaped, with room to spare.
    maxResultChars: 120_000,
  },
  {
    name: "create_knowledge_article",
    description:
      'Add a new article to this workspace\'s knowledge base; every agent of the workspace can then search and read it. The user must confirm it first: call without `confirmation` to get a code, tell the user exactly what you will write and why, ask them to reply "confirm <code>" (the chat shows them a Confirm button), and end your turn. Call again with the same fields and `confirmation` only after their reply confirms it. Never put secrets in an article. ApexBuild\'s own articles are read-only.',
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.create_knowledge_article,
    ownTransactions: true,
    handler: knowledgeTools.createKnowledgeArticle,
  },
  {
    name: "update_knowledge_article",
    description:
      'Change a workspace knowledge base article\'s title, summary or body; send only what changes. Pass the article slug as `article`, and its `updatedAt` from read_knowledge if you loaded it (otherwise the current version is edited). The user must confirm it first: call without `confirmation` to get a code, tell the user exactly what will change and why, ask them to reply "confirm <code>" (the chat shows them a Confirm button), and end your turn. Call again with the same fields and `confirmation` only after their reply confirms it. ApexBuild\'s own and director-level articles can\'t be edited.',
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.update_knowledge_article,
    ownTransactions: true,
    handler: knowledgeTools.updateKnowledgeArticle,
  },
  {
    name: "delete_knowledge_article",
    description:
      'Delete one of this workspace\'s knowledge base articles for good; every agent of the workspace stops seeing it. The user must confirm it first: call without `confirmation` to get a code, tell the user which article will be deleted and why, ask them to reply "confirm <code>" (the chat shows them a Confirm button), and end your turn. Call again with the same fields and `confirmation` only after their reply confirms it. ApexBuild\'s own and director-level articles can\'t be deleted.',
    roles: ["manager"],
    level: "workspace",
    input: toolSchemas.delete_knowledge_article,
    ownTransactions: true,
    handler: knowledgeTools.deleteKnowledgeArticle,
  },
];

/**
 * The tools that reach every connector tool, for
 * both roles. Offered only to the runs of a workspace with a usable
 * connector, beside its tools of their own (`connectorToolSpecsFor`).
 * Listing reads ApexBuild's cache; a call reaches the server, so it is
 * `remote`.
 */
const CONNECTOR_PLATFORM_TOOLS: PlatformTool[] = [
  {
    name: "list_connector_tools",
    description: CONNECTOR_TOOL_DESCRIPTIONS.list_connector_tools,
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.list_connector_tools,
    ownTransactions: true,
    handler: connectorTools.listTools,
    connection: "connectors",
    // Input schemas.
    maxResultChars: 60_000,
  },
  {
    name: "call_connector_tool",
    description: CONNECTOR_TOOL_DESCRIPTIONS.call_connector_tool,
    roles: ["manager", "worker"],
    level: "workspace",
    input: toolSchemas.call_connector_tool,
    handler: connectorTools.callTool,
    remote: true,
    connection: "connectors",
    maxResultChars: 60_000,
  },
];

/**
 * The director tools: level `director`, offered only to
 * the account's director. Every handler resolves the workspace from its input
 * and checks the caller's own membership before touching data, so a director
 * is never more powerful than the signed-in user.
 */
const DIRECTOR_TOOLS: PlatformTool[] = [
  {
    name: "list_workspaces",
    description:
      "List every workspace the signed-in user can open, with their role, slug, settings and the organization that owns it. `adminOnly` narrows it to the ones they administer.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_workspaces,
    ownTransactions: true,
    handler: directorTools.listWorkspaces,
  },
  {
    name: "get_workspace",
    description:
      "Read one workspace the user can open (by slug or id): its settings and the user's role. A workspace the user can't open is refused.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.get_workspace,
    ownTransactions: true,
    handler: directorTools.getWorkspace,
  },
  {
    name: "create_workspace",
    description:
      "Create a workspace in an organization the signed-in user administers: `organization` (id or name), or their own by default. Everyone in the organization can open it. The slug is derived from the name.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.create_workspace,
    ownTransactions: true,
    handler: directorTools.createWorkspace,
  },
  {
    name: "update_workspace",
    description:
      "Change a workspace's name, description, auto-merge (`autoMerge`) or whether merges wait for GitHub Actions (`waitForCi`), or move it to another `organization` (id or name) the user administers too: then the people of that organization can open it, and those only in the old one no longer can. Admins only. The slug never changes. (The git commit author is each user's own, in Settings → Git access.)",
    roles: ["director"],
    level: "director",
    input: toolSchemas.update_workspace,
    ownTransactions: true,
    handler: directorTools.updateWorkspace,
  },
  {
    name: "list_workspace_members",
    description:
      "List everyone who can open a workspace: account id, name, email, role and when they joined. They are the members of its organization; people are added and removed there. Admins only.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_workspace_members,
    ownTransactions: true,
    handler: directorTools.listWorkspaceMembers,
  },
  {
    name: "list_organizations",
    description:
      "List the signed-in user's organizations: id, name, their role, whether it is their own (where new workspaces go by default), and how many members, workspaces and workers it has. An organization owns workspaces; its members can open all of them, with the same role in each.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_organizations,
    ownTransactions: true,
    handler: directorTools.listOrganizations,
  },
  {
    name: "list_organization_members",
    description:
      "List everyone in an organization (by id or name): account id, name, email, role and when they joined. Its admins only.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_organization_members,
    ownTransactions: true,
    handler: directorTools.listOrganizationMembers,
  },
  {
    name: "search_organization_users",
    description:
      "Search the server's accounts by name or email for people who could be added to an organization. Its admins only. Returns account id, name, email and avatar; accounts already in the organization are left out.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.search_organization_users,
    ownTransactions: true,
    handler: directorTools.searchOrganizationUsers,
  },
  {
    name: "add_organization_member",
    description:
      'Add an existing account to an organization by account id, as "member" (default) or "admin": they can open every workspace it has, now and later. Its admins only; search_organization_users finds accounts that are not members yet.',
    roles: ["director"],
    level: "director",
    input: toolSchemas.add_organization_member,
    ownTransactions: true,
    handler: directorTools.addOrganizationMember,
  },
  {
    name: "update_organization_member",
    description:
      'Change a member\'s role between "admin" and "member" (by account id), in the organization and all its workspaces. Its admins only; the last admin cannot be demoted.',
    roles: ["director"],
    level: "director",
    input: toolSchemas.update_organization_member,
    ownTransactions: true,
    handler: directorTools.updateOrganizationMember,
  },
  {
    name: "remove_organization_member",
    description:
      "Remove someone from an organization by account id: they lose all its workspaces. Its admins only; the last admin cannot be removed. Their sessions and tasks stay.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.remove_organization_member,
    ownTransactions: true,
    handler: directorTools.removeOrganizationMember,
  },
  {
    name: "list_workspace_repositories",
    description:
      "List a workspace's git repositories with the signed-in user's own git access to each: id, name, URL, description, default branch, whether it is public or read-only in the workspace, whether ApexBuild deletes merged branches, and the credential that reaches it. Any member may read it.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_workspace_repositories,
    ownTransactions: true,
    handler: directorTools.listWorkspaceRepositories,
  },
  {
    name: "add_workspace_repository",
    description:
      "Attach a git repository to a workspace by HTTPS URL. Admins only. ApexBuild checks the URL and the admin's own credential first (the named credentialId, or the best one for its host); pass public: true to add it without a credential, cloneable read-only by anyone. Optional: name (default from the URL), description, defaultBranch (default from the host), deleteBranchAfterMerge and readOnly. The admin gets access through the credential used; other members whose own credentials can read it are connected in the background.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.add_workspace_repository,
    ownTransactions: true,
    handler: directorTools.addWorkspaceRepository,
  },
  {
    name: "update_workspace_repository",
    description:
      "Change a workspace repository's settings: name, description, defaultBranch, deleteBranchAfterMerge (ApexBuild deletes a session's branch after merging it), readOnly, or refresh to read the default branch from the host again with your own access. Admins only. `repository` is its id, its name in the workspace or its URL. Only the fields sent change.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.update_workspace_repository,
    ownTransactions: true,
    handler: directorTools.updateWorkspaceRepository,
  },
  {
    name: "delete_workspace_repository",
    description:
      "Remove a repository from a workspace. Admins only. The repository's settings and members' access rows go with it; branches already pushed to the host stay there. `repository` is its id, its name in the workspace or its URL. This can't be undone in the workspace; follow the session's autonomy level.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.delete_workspace_repository,
    ownTransactions: true,
    handler: directorTools.deleteWorkspaceRepository,
  },
  {
    name: "list_model_secrets",
    description:
      "List the user's own model secrets (Settings → Model secrets), without their values. Every run of theirs uses them: their chats, task sessions, subagents, the workflows they execute and this director.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_model_secrets,
    ownTransactions: true,
    handler: directorTools.listModelSecrets,
  },
  {
    name: "delete_model_secret",
    description:
      "Remove one of the user's own model secrets by variable name (e.g. ANTHROPIC_API_KEY). Their runs then use the worker's own credentials for that provider.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.delete_model_secret,
    ownTransactions: true,
    handler: directorTools.deleteModelSecret,
  },
  {
    name: "list_workspace_agents",
    description:
      "List the user's own manager and worker agents in a workspace (agents belong to one member; each member has their own) with their role, models and priorities, whether they are the default manager and whether they can run now.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_workspace_agents,
    ownTransactions: true,
    handler: directorTools.listWorkspaceAgents,
  },
  {
    name: "create_workspace_agent",
    description:
      "Register a manager or worker agent of the user's own in a workspace: it runs with their model secrets. Any member may. Body: name, role, runtimes (1–5 runtime/model choices; priority 1 is tried first, the next ones when it fails before replying, and equal priorities take turns) and optional instructions (the system prompt); a manager may be their default.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.create_workspace_agent,
    ownTransactions: true,
    handler: directorTools.createWorkspaceAgent,
  },
  {
    name: "update_workspace_agent",
    description:
      "Change one of the user's own agents in a workspace: name, description, instructions (empty clears them), runtimes (replaces all its models) or default-manager status.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.update_workspace_agent,
    ownTransactions: true,
    handler: directorTools.updateWorkspaceAgent,
  },
  {
    name: "delete_workspace_agent",
    description:
      "Delete one of the user's own agents in a workspace. Runs already started keep their configuration; their sessions using it switch to their default manager.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.delete_workspace_agent,
    ownTransactions: true,
    handler: directorTools.deleteWorkspaceAgent,
  },
  {
    name: "list_workspace_sessions",
    description:
      "List the sessions of a workspace the director may see: the user's own chats and the workspace-owned task and workflow transcripts. Another member's chat is never listed. `query` matches titles and message text.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_workspace_sessions,
    ownTransactions: true,
    handler: directorTools.listWorkspaceSessions,
  },
  {
    name: "read_session",
    description:
      "Read one session's messages in order, one page from `offset`, with its latest run issues on the first page. Only the user's own sessions and workspace-owned task/workflow transcripts can be read; another member's chat is refused.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.read_session,
    handler: directorTools.readSession,
    // A page of 50 messages of up to 4 000 characters each.
    maxResultChars: 60_000,
  },
  {
    name: "start_manager_session",
    description:
      "Start a new chat session for the signed-in user in a workspace and send the manager a first message. `agent` is a manager id or name; default: the workspace's default manager. Returns the session and run.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.start_manager_session,
    handler: directorTools.startManagerSession,
  },
  {
    name: "send_manager_message",
    description:
      "Send a message to one of the signed-in user's own chat sessions in a workspace. When a reply is already in progress the message waits in the session's queue and starts when that reply ends; the result says which. Fails when the session isn't theirs.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.send_manager_message,
    ownTransactions: true,
    handler: directorTools.sendManagerMessage,
  },
  {
    name: "retry_session_run",
    description:
      "Queue the last prompt of one of the user's own chat sessions again, as the chat's Retry button does. `note` is for the user and the audit trail, not the manager.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.retry_session_run,
    ownTransactions: true,
    handler: directorTools.retrySessionRun,
  },
  {
    name: "list_workspace_tasks",
    description:
      'List tasks on the boards of the workspaces the signed-in user can open, newest first: id, number, title, status, priority, when it was archived, the workspace id and slug, and the id of the task\'s session. `workspace` is a slug or id; without it every workspace the user can open is covered. `status` filters by one of the board\'s own statuses (backlog, todo, in_progress, in_review, done, cancelled; a label like "In review" works too). `archived` picks which tasks: `exclude` (default, the board), `include` (archived tasks too) or `only` (archived tasks alone). `limit` is 1–100, default 50. get_workspace_task reads one task\'s description and activity.',
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_workspace_tasks,
    handler: directorTools.listWorkspaceTasks,
    // 100 tasks with a title, two ids and a slug each.
    maxResultChars: 60_000,
  },
  {
    name: "get_workspace_task",
    description:
      "Read one task in a workspace the signed-in user can open: its description, status, priority, assignee, labels, timestamps (completion and archive included), the workspace, its session id and its last 30 activity entries (changes and comments). `task` is its id, its number, or \"#12\".",
    roles: ["director"],
    level: "director",
    input: toolSchemas.get_workspace_task,
    handler: directorTools.getWorkspaceTask,
  },
  {
    name: "create_workspace_task",
    description:
      "Create a task on a workspace's board, as any member of that workspace can on the board: `workspace` is a slug or id, `assignee` is a workspace member's id, email or name (tasks are assigned to people, never to agents), and `labels` are the workspace's label names. A status name or label (\"In review\") works. Assigning records the assignee only; the assignee starts their manager from the task page.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.create_workspace_task,
    handler: directorTools.createWorkspaceTask,
  },
  {
    name: "update_workspace_task",
    description:
      'Edit one task on its workspace board: any of title, description, status, priority, assignee (a member\'s id, email or name, or "none" to unassign; tasks are assigned to people, never to agents), labels (`labels` replaces them; `add_labels` and `remove_labels` change some), or `archived` (true archives, false restores). A status is one of the board\'s own: backlog, todo, in_progress, in_review, done, cancelled (its label, "In review", works too). The board\'s update runs, so activity, completion time, workflow triggers and notices follow it. Returns the updated task and what changed. Assigning records the assignee only; the assignee starts their manager from the task page.',
    roles: ["director"],
    level: "director",
    input: toolSchemas.update_workspace_task,
    handler: directorTools.updateWorkspaceTask,
  },
  {
    name: "comment_on_workspace_task",
    description:
      "Add a comment to one task's activity log in a workspace the signed-in user can open. `task` is its id, its number, or \"#12\".",
    roles: ["director"],
    level: "director",
    input: toolSchemas.comment_on_workspace_task,
    handler: directorTools.commentOnWorkspaceTask,
  },
  {
    name: "delete_workspace_task",
    description:
      "Delete one task for good from a workspace the signed-in user can open: the task, its activity and comments, and its session (stopping its runs and removing its files) are removed. This can't be undone; archiving (update_workspace_task with archived: true) only hides the task. `task` is its id, its number, or \"#12\".",
    roles: ["director"],
    level: "director",
    input: toolSchemas.delete_workspace_task,
    ownTransactions: true,
    handler: directorTools.deleteWorkspaceTask,
  },
  {
    name: "list_escalations",
    description:
      'List watchdog escalations in the workspaces the user can open, newest first. `status` defaults to "open"; `all` includes resolved and dismissed ones.',
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_escalations,
    ownTransactions: true,
    handler: directorTools.listEscalations,
  },
  {
    name: "resolve_escalation",
    description:
      'Mark an escalation "resolved" (default) or "dismissed", with a note saying what was done. Refused when its workspace is not one the user can open.',
    roles: ["director"],
    level: "director",
    input: toolSchemas.resolve_escalation,
    ownTransactions: true,
    handler: directorTools.resolveEscalation,
  },
  {
    name: "notify_user",
    description:
      "Write an inbox notification for the signed-in user in a workspace, optionally linked to a session. This is the only way to contact them: no email or push is sent.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.notify_user,
    handler: directorTools.notifyUser,
  },
  {
    name: "get_platform_overview",
    description:
      "A compact cross-workspace overview for the signed-in user: workspace count, active and failed runs, open tasks and escalations, and their unread inbox count.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.get_platform_overview,
    handler: directorTools.getPlatformOverview,
  },
  {
    name: "list_run_issues",
    description:
      "List what went wrong around runs, newest first, with a console tail: failed runs, requeues, expired leases and sandbox exits. Scope it by workspace and/or one session; only issues of sessions the user can read are returned.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_run_issues,
    handler: directorTools.listRunIssues,
    // Up to 100 issues with a shortened console tail each.
    maxResultChars: 60_000,
  },
];

/**
 * GitHub through the server's GitHub App, for the
 * director: every permission the installations granted, reaching what the
 * user's workspace role allows; or, for a workspace's repository no
 * connection covers, with the user's own access token. Both reach GitHub, so both are `remote`: a
 * write is made once per call even when the runner retries it.
 */
const GITHUB_TOOLS: PlatformTool[] = [
  {
    name: "list_github_connections",
    description:
      "List the GitHub App installations connected to the workspaces the user can open (or one workspace): each one's GitHub account, the workspace's repositories through it, what github_api reaches through it (as a workspace admin, every repository the installation can access; as a member, only the workspace's repositories) and the permissions it carries. `tokenRepositories` are the workspace's repositories github_api reaches with the user's own access token instead, because no connection is for their account. Read it before github_api to know which workspace and account to use.",
    roles: ["director"],
    level: "director",
    input: toolSchemas.list_github_connections,
    handler: githubTools.listGitHubConnections,
    remote: true,
    maxResultChars: 60_000,
  },
  {
    name: "github_api",
    description:
      'Call GitHub\'s REST API (or GraphQL at /graphql) through a workspace\'s GitHub App connection, as the app, with every permission its installation granted: issues, pull requests and reviews, branches and commits, file contents, Actions runs and job logs, checks, releases, and whatever else the app may do. Without a connection for the repository\'s account it uses the access token the user reaches the repository with: only /repos/{owner}/{repo} paths of the workspace\'s own repositories, as the user (what you write there carries their name), with what the token allows. `path` is relative to https://api.github.com with its query ("/repos/acme/web/pulls?state=open", "/repos/acme/web/actions/jobs/123/logs"); `body` is the JSON GitHub\'s endpoint takes; `account` picks the connection when the path names no account. The answer is GitHub\'s status, `link` for pagination, and its JSON (a log\'s end). Destructive calls (any DELETE, merges, moving a branch, protection, secrets, access, repository settings, GraphQL mutations, writes outside a repository) are not sent at first in an Ask first session: the answer has a confirmation code. Tell the user what the call will do, ask them to reply "confirm <code>", and end your turn. Call again with `confirmation` only after they did. In a session whose autonomy level is Automatic approval they are approved automatically and go straight through: do not pass `confirmation`.',
    roles: ["director"],
    level: "director",
    input: toolSchemas.github_api,
    handler: githubTools.githubApi,
    remote: true,
    // A page of issues or pull requests, a diff, or the end of a log.
    maxResultChars: 60_000,
  },
];

const TOOLS: PlatformTool[] = [
  ...TASK_TOOLS,
  ...SESSION_TOOLS,
  ...AGENT_TOOLS,
  ...REPOSITORY_TOOLS,
  ...MERGE_TOOLS,
  ...KNOWLEDGE_TOOLS,
  ...CONNECTOR_PLATFORM_TOOLS,
  ...DIRECTOR_TOOLS,
  ...GITHUB_TOOLS,
];
const registered = new Set(TOOLS.map((t) => t.name));
for (const name of PLATFORM_TOOLS) {
  if (!registered.has(name)) {
    throw new Error(`Platform tool ${name} is not registered.`);
  }
}
const runnerTools = new Set<string>(RUNNER_TOOLS);
for (const tool of TOOLS) {
  if (runnerTools.has(tool.name)) {
    throw new Error(`Platform tool ${tool.name} takes a runner tool's name.`);
  }
  // `__` marks a connector's tool.
  if (isConnectorToolName(tool.name)) {
    throw new Error(`Platform tool ${tool.name} looks like a connector tool.`);
  }
}

/** The level a role works at: directors are account-level, the rest workspace. */
const levelFor = (role: AgentRole) => (role === "director" ? "director" : "workspace");

/**
 * Whether a role may call a tool. Roles and levels must both match: a director
 * gets the director set only, a manager or worker the workspace set only.
 */
const allowed = (tool: PlatformTool, role: AgentRole) =>
  tool.roles.includes(role) &&
  // A director normally gets director-level tools, but the read-only knowledge
  // tools are shared: both roles may call them (the handler scopes them).
  ((tool.level ?? "workspace") === levelFor(role) ||
    (role === "director" && (tool.level ?? "workspace") === "workspace"));

/** The tool specs to send with a run of `role`, as the model sees them. */
export function toolSpecsFor(role: AgentRole): PlatformToolSpec[] {
  // A connection's tools come with the connection (`connectorToolSpecsFor`).
  return TOOLS.filter((tool) => allowed(tool, role) && !tool.connection).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: toolJsonSchema(tool.input),
  }));
}

/**
 * The tool named `name`, if a run of `role` may call it: a registered one,
 * or a connector's (`<slug>__<tool>`), which workspace agents may call when
 * their run was given it.
 */
export function toolFor(name: string, role: AgentRole): PlatformTool | undefined {
  const tool = TOOLS.find((t) => t.name === name) ?? (isConnectorToolName(name) ? connectorPlatformTool(name as `${string}__${string}`) : undefined);
  return tool && allowed(tool, role) ? tool : undefined;
}
