// The MCP server: one Apex API client (a user's API key) and the tools that
// act through it. Both transports, stdio (`./index.ts`) and Streamable
// HTTP (`./handler.ts`), build the same server.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { ApexClient } from "./client.ts";
import { registerAgentTools } from "./tools/agents.ts";
import { createWorkspacePicker } from "./tools/common.ts";
import { registerDirectorTools } from "./tools/director.ts";
import { registerEnvironmentTools } from "./tools/environment.ts";
import { registerInboxTools } from "./tools/inbox.ts";
import { registerKnowledgeTools } from "./tools/knowledge.ts";
import { registerServerTools } from "./tools/server.ts";
import { registerSessionTools } from "./tools/sessions.ts";
import { registerTaskTools } from "./tools/tasks.ts";
import { registerUsageTools } from "./tools/usage.ts";
import { registerWorkflowTools } from "./tools/workflows.ts";
import { registerWorkspaceTools } from "./tools/workspaces.ts";
import { SERVER_NAME, SERVER_TITLE, VERSION } from "./version.ts";

export type ServerOptions = {
  /** Default workspace when a tool call doesn't name one (`APEX_WORKSPACE`). */
  workspace?: string;
};

const INSTRUCTIONS = `ApexBuild is a self-hosted workspace for AI agents: chat sessions with manager agents that do real work (clone repositories, run commands, edit code), a shared task board, workflows, and an inbox.

How to use these tools:
- Start with list_workspaces unless you know the workspace. Every workspace tool takes a \`workspace\` slug or id; when omitted, APEX_WORKSPACE or the account's only workspace is used. A session is named by its id alone, whatever its workspace. The inbox is one for all workspaces: there \`workspace\` only narrows it, and omitting it means every workspace.
- To do work with an agent, use chat: it creates a session when needed, sends the message, and waits for the reply. Agent runs can take minutes; if chat returns while the run is still going, call wait_for_run with the run id. To watch a running session cheaply, use list_sessions (it shows real last activity and what the run is doing) or get_session_progress (last tool calls, counts and new activity since a cursor) instead of reading the whole transcript.
- Use attach_file to upload a file from this machine, then pass the returned id in \`attachments\`.
- Your agents are yours: list_agents, get_agent, create_agent, update_agent and delete_agent manage manager and worker agents in a workspace; a new agent runs with your account model secrets (Settings → Model secrets). get_director and update_director read and change the account-level Director (Settings → Director).
- get_usage_limits shows how much of your own plan limits are left for your model providers (Claude, OpenCode Go, Codex, Vercel Token Pass): the same usage windows, plans, resets and errors the sidebar shows, read with the credentials your own runs use, from its cached endpoint.
- Workspace environment variables are encrypted name/value pairs every agent run of a workspace gets in its environment: list_environment_variables shows names only, set_environment_variable adds or replaces a value (write-only, workspace admins; never repeat it), and delete_environment_variable removes one. Workspace admins can also edit them in Workspace → Environment variables.
- Tasks are referenced by id or by their number (#12). list_tasks shows the board; create_task, update_task and comment_on_task write to it.
- Repositories: list_repositories shows the workspace's repositories with your own access; workspace admins can attach one with add_repository, change its settings with update_repository (name, description, default branch, delete_branch_after_merge, read_only) and remove it with delete_repository.
- The knowledge base holds articles every agent in the workspace can search and read: ApexBuild's own (ids start with apex-, read-only) and the members' (conventions, how-tos). search_knowledge and get_knowledge_article read it; create_knowledge_article, update_knowledge_article and delete_knowledge_article write the workspace's articles as you. A workspace's managers can add, change or delete workspace articles from a chat only after that session's user confirms the exact call, so write them for agents, and never put secrets in them.
- Workflows can be read and run by any member; workspace admins can create, edit, pause and delete them and manage their webhook link. A workflow is a graph: create_workflow can start it from a trigger, and update_workflow replaces the trigger or the whole graph. A workflow runs as its executor: update_workflow take_over makes you the executor, and hand_over_to asks another member to take it over (they accept it in the editor).
- Server settings (registration invites and accounts, the GitHub App) are for server admins: create_registration_invite, list_server_users, get_github_app and the like answer 403 for everyone else. Creating the GitHub App itself needs a browser.
- Everything acts as the API key's user: the same workspaces and data they see in Apex.`;

export function createApexServer(client: ApexClient, options: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: VERSION },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
  );
  const context = {
    client,
    pickWorkspace: createWorkspacePicker(client, options.workspace),
  };
  registerWorkspaceTools(server, context);
  registerSessionTools(server, context);
  registerTaskTools(server, context);
  registerAgentTools(server, context);
  registerUsageTools(server, context);
  registerDirectorTools(server, context);
  registerWorkflowTools(server, context);
  registerInboxTools(server, context);
  registerKnowledgeTools(server, context);
  registerEnvironmentTools(server, context);
  registerServerTools(server, context);
  return server;
}
