# @apex/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server for ApexBuild. It connects with a **personal API key**, or an **OAuth sign-in** in [HTTP](#http), and gives the client — Claude Desktop, Claude Code, Cursor, or any other MCP client — the same workspaces, sessions, tasks, agents, workflows, inbox and repositories that the user has in Apex, plus Server settings for server admins.

Either one acts as its user. It can't change the account's password, create keys or connect other clients; those always need the browser.

## Quick start

1. In Apex, open **Settings → API keys** (`/settings/api-keys`) and create a key. Give it a name like "Claude Desktop" and copy it: it is shown once.
2. Make sure the app is reachable at `APEX_URL` (for local development, `http://localhost:3000`).
3. Run the server from the repository root:

```sh
APEX_URL=http://localhost:3000 \
APEX_API_KEY=apex_... \
npm run mcp
```

It speaks MCP on stdin/stdout and logs to stderr. A client normally starts it for you (next section). Clients that speak HTTP need none of this: the app itself serves MCP at `/mcp` ([HTTP](#http)).

Node 24 or newer is needed (the package is TypeScript source, run directly by Node's type stripping; there is no build step).

## Connect a client

If Apex has a public URL, give the client the URL that **Settings → API keys** shows and sign in when it opens the browser; there is nothing to install and no key to copy:

- **Claude** (web, desktop, mobile): Settings → Connectors → Add custom connector. Claude connects from Anthropic's servers, so Apex must be reachable from the internet over HTTPS.
- **Claude Code**: `claude mcp add --transport http apex https://apex.example.com/mcp`, then `/mcp` to sign in.
- **Cursor**: `{ "mcpServers": { "apex": { "url": "https://apex.example.com/mcp" } } }` in `mcp.json`.

Otherwise the client starts the server itself, with a key:

### Claude Desktop

Add the server to `claude_desktop_config.json` (Settings → Developer → Edit Config). Use an absolute path to this repository.

```json
{
  "mcpServers": {
    "apex": {
      "command": "node",
      "args": ["/absolute/path/to/apexbuild/packages/mcp/src/index.ts"],
      "env": {
        "APEX_URL": "https://apex.example.com",
        "APEX_API_KEY": "apex_..."
      }
    }
  }
}
```

### Claude Code

```sh
claude mcp add apex \
  --env APEX_URL=https://apex.example.com \
  --env APEX_API_KEY=apex_... \
  -- node /absolute/path/to/apexbuild/packages/mcp/src/index.ts
```

`--scope user` makes it available in every project; the default is the current project.

### Cursor

Add to `.cursor/mcp.json` (project) or the global MCP settings, with the same shape as Claude Desktop:

```json
{
  "mcpServers": {
    "apex": {
      "command": "node",
      "args": ["/absolute/path/to/apexbuild/packages/mcp/src/index.ts"],
      "env": { "APEX_URL": "https://apex.example.com", "APEX_API_KEY": "apex_..." }
    }
  }
}
```

### Anything else

Clients that speak MCP over stdio run `node packages/mcp/src/index.ts` with `APEX_URL` and `APEX_API_KEY` in its environment. Clients that speak Streamable HTTP connect to [`/mcp`](#http) and send `Authorization: Bearer <key>` on every request.

### Several workspaces

When the account has more than one workspace, pass `workspace` to a tool (its slug or id; `list_workspaces` shows them). To skip that, set `APEX_WORKSPACE`:

```json
"env": { "APEX_URL": "...", "APEX_API_KEY": "...", "APEX_WORKSPACE": "acme" }
```

With one workspace, tools use it automatically.

## Configuration

Of the stdio command:

| Variable | Default | Meaning |
| --- | --- | --- |
| `APEX_URL` | — (required) | The Apex app's URL, e.g. `https://apex.example.com`. |
| `APEX_API_KEY` | — | The personal API key (required). |
| `APEX_WORKSPACE` | the account's only workspace | Default workspace slug or id for tools that omit `workspace`. |

## Tools

All tools act as the API key's user. Workspace tools accept `workspace` (slug or id); see [Several workspaces](#several-workspaces). Tools that take a `session_id` need none: the id says which session, in any workspace.

| Tool | What it does |
| --- | --- |
| `whoami` | The account the key belongs to; a good first call when something is refused. |
| `list_workspaces` | The workspaces the account can open, with slugs, names, roles, ids and the organization each belongs to. |
| `list_repositories` | The workspace's git repositories, their default branches and your own git access to each. |
| `add_repository` | Attach a repository to the workspace by HTTPS URL (workspace admins). Checks the URL with your own credential, or `public: true` to add it without one. |
| `update_repository` | Change a workspace repository's name, description, default branch, delete-branch-after-merge or read-only setting, or refresh its default branch (workspace admins). |
| `delete_repository` | Remove a repository from the workspace (workspace admins); branches already on the host stay there. |
| `list_environment_variables` | The workspace's encrypted environment variables: names and when each was saved only, never values. |
| `set_environment_variable` | Add or replace a workspace environment variable (workspace admins). The value is stored encrypted, is never returned again, and every run of the workspace gets it in its environment; don't repeat the value in your reply. |
| `delete_environment_variable` | Remove a workspace environment variable (workspace admins). Runs queued after it no longer get it. |
| `list_runtimes` | The agent runtimes and models this server offers. |
| `get_usage_limits` | How much of your own plan limits your model providers (Claude, OpenCode Go, Codex, Vercel Token Pass and any others the sidebar lists) have used, once for each of your model secrets: plan, state, each window's percent used of its 100% limit and reset time, and any error or not-configured message. Read with the credentials your own runs use (your account's model secrets; in the desktop app also the computer's sign-ins) from the sidebar's cached account model-usage route; never secrets or credentials. |
| `list_sessions` | The user's chat sessions, newest first, with run status, real last activity and what the active run is doing; `archived: true` lists the archive. |
| `get_session` | One session's details and transcript, with its last activity and current activity, optionally with the agent's tool calls, how long each ran and the total per tool. |
| `get_session_progress` | A lightweight progress view of a session for polling: status, activity, last N tool calls with truncated results and durations, tool-call and commit counts, latest test result, and (`since`) only newer activity. |
| `create_session` | Create a session, optionally with a first message that starts a run. |
| `send_message` | Send a message to a session and start the run; returns immediately. |
| `chat` | **The main one.** Create or reuse a session, send the message, wait for the agent's reply. |
| `wait_for_run` | Wait for a run to finish and return its status and reply (after `send_message` or a `chat` timeout). |
| `stop_session` | Cancel the session's active run and all its subagents. |
| `archive_session` | Archive a session, or restore it with `archived: false`. |
| `delete_session` | Delete a session and its messages, files and runs for good. |
| `attach_file` | Upload a file from this machine to a session; pass the returned id in `attachments`. |
| `list_tasks` | The task board, filtered by status, priority, assignee or label (archived tasks with `archived: true`). |
| `get_task` | One task with its description and activity log. |
| `create_task` | Create a task, optionally assigned to an agent and with labels (by name). |
| `update_task` | Change title, description, status, priority, assignee or labels (`labels`, `add_labels`, `remove_labels`), or archive it. |
| `list_task_labels` | The workspace's task labels, with color and description. |
| `create_task_label` | Add a task label to the workspace. |
| `comment_on_task` | Add a comment to a task. |
| `delete_task` | Delete a task for good. |
| `list_agents` | Your manager and worker agents in the workspace (each member owns theirs and runs with their account model secrets). |
| `get_agent` | One of your agents: instructions, models with their priorities and configuration issues. |
| `create_agent` | Register one of your manager or worker agents: name, role, description, instructions and `runtimes`, its 1–5 models (runtime, model, thinking, priority). Priority 1 is tried first, and models with the same priority take turns. Runtime, model and effort/thinking are checked against `list_runtimes`; it runs with your account model secrets. |
| `update_agent` | Change one of your agents' name, description, instructions, models, or make it your default manager. |
| `delete_agent` | Delete one of your agents for good. Runs already started keep their configuration; your sessions switch to your default manager. |
| `get_director` | Read your account's Director settings: name, instructions, models with their priorities and configuration issues. |
| `update_director` | Change your account's Director: name, instructions or models, validated against the runtime catalog. |
| `list_workflows` | The workspace's workflows, triggers and last run. |
| `get_workflow` | One workflow's trigger and graph. |
| `create_workflow` | Create a workflow with a trigger (manual, schedule, webhook, task event, session event) or a whole graph. Workspace admins. |
| `update_workflow` | Change a workflow's name, description, on/off, trigger or whole graph, take it over (`take_over`) or ask another member to take it over (`hand_over_to`). Workspace admins. |
| `delete_workflow` | Delete a workflow and its runs. Workspace admins. |
| `rotate_workflow_webhook` | Create or replace a webhook trigger's secret link (shown once). Workspace admins. |
| `revoke_workflow_webhook` | Stop the workflow's webhook link from working. Workspace admins. |
| `run_workflow` | Start a manual run; optionally wait for it. |
| `list_workflow_runs` | The workflow's runs, newest first. |
| `get_workflow_run` | One run's node statuses, agent outputs and (optionally) the log. |
| `cancel_workflow_run` | Cancel a running workflow run. |
| `list_inbox` | The user's notifications of all their workspaces, or of one, with the unread count. |
| `mark_inbox_read` | Mark one item or everything read, in all workspaces or in one. |
| `archive_inbox_item` | Move one item, or every item, out of the inbox, in all workspaces or in one. |
| `list_registration_invites` | Whether public sign-up is open and which invite links work. Server admins. |
| `create_registration_invite` | Create a one-use invite link (returned once, 1–30 days). Server admins. |
| `revoke_registration_invite` | Revoke an invite link. Server admins. |
| `list_server_users` | Every account on the server, with server-admin and workspace counts. Server admins. |
| `set_server_admin` | Make an account a server admin, or take that away. Server admins. |
| `delete_server_user` | Delete an account, with what happened to its organizations and their workspaces. Server admins. |
| `get_github_app` | The server's GitHub App, its links and installations. Server admins. |
| `delete_github_app` | Delete the GitHub App and every workspace's GitHub connection. Server admins. |

Tasks can be named by id or by the number the app shows: `task: "#12"`.

## How it behaves

- **Apex agents do real work.** `chat` waits up to `timeout_seconds` (default 180, max 900) for the reply. A run that outlives the wait keeps going; `wait_for_run` with its run id picks it up again. Wakes after subagents continue as separate runs.
- **Watching a running session.** `list_sessions` shows a real `last activity` time (updated on every tool call and message, separate from the turn's `updated`) and the agent's current step as `activity`. `get_session_progress` is the small poll view: the last N tool calls with truncated results, tool-call and commit counts, the latest test result, and a `cursor`; pass `since: <cursor>` (or an ISO time) to get only newer activity.
- **Results are text**, written for a model to read: a session transcript, a task list, a run summary. Long sessions are capped; open Apex for the full view.
- **Usage limits are personal and read-only.** `get_usage_limits` calls `GET /api/account/model-usage`, the account-level route the sidebar uses: it reads with the key owner's own model secrets, or in the desktop app the computer's sign-ins, through the same cache (2 minutes, 5 for Claude's header probe, 1 for errors; `refresh: true` maps to `?refresh=1` and still reuses answers from the last 20 seconds) and returns plans, states, windows and messages — never secrets, tokens or credentials.
- **Errors are tool errors**, not crashes: a wrong key, a workspace the user isn't in, or an unknown task number comes back as an `isError` result with what to do next.
- **Read and write.** Creating, updating and commenting on tasks, chatting, running workflows and managing the inbox are all writes and show up in Apex immediately. Workspace admins can also create, edit, pause and delete workflows (and their webhook links) and set or delete the workspace's environment variables (values are write-only and never returned); the API validates every graph. Server admins get the server settings tools (registration and accounts, the GitHub App); everyone else gets a clear 403. Creating the GitHub App itself needs a browser at Settings → GitHub App.
- **Files.** `attach_file` reads a path on the machine running the MCP server, uploads it to a session, and returns a file id. Over HTTP that path is on the server's machine, so use the app or the stdio command for local files.

## HTTP

The server mounts the same tools at `/mcp` with a Web handler:

```ts
import { createMcpHandler, MCP_METADATA_PATH } from "@apex/mcp";

const mcp = createMcpHandler({
  baseUrl: "http://127.0.0.1:3000", // where the API answers
  // Turns on OAuth sign-in; leave out for API keys only.
  oauth: { resource: "https://apex.example.com/mcp", issuer: "https://apex.example.com" },
});

const response = await mcp(request); // Request → Response
```

- Route `/mcp` **and** `/.well-known/oauth-protected-resource` (`MCP_METADATA_PATH`, with anything after it) to the handler, for every method.
- Both options are read on every request, so an object with getters works when the port is only known later.
- Streamable HTTP, stateless: each `POST` carries `Authorization: Bearer <API key or OAuth access token>` and gets one JSON answer. `GET` and `DELETE` are 405.
- The handler calls the REST API at `baseUrl` with the caller's token, so it can do exactly what the caller can.
- With `oauth`, a client without a token gets a 401 that leads it to Apex, where the user signs in and allows it. Clients register themselves, so there is no client id to create. An expired access token gets a 401 too, and a 503 when the API can't be reached.
- A reverse proxy in front must allow a response to take as long as `chat`'s `timeout_seconds` (180 s by default, up to 900 s).

## Security

- API keys are personal, hashed at rest, and revocable in **Settings → API keys**. Revoking one stops it on the next request.
- A key does what its user does in the API: everything in their workspaces, and — for a server admin — Server settings (registration invites and accounts, the GitHub App). It **can't** change the password, sign the account out, or list/create/revoke API keys — those routes need the browser session, so a leaked key can't lock the owner out or mint replacements.
- The key is never printed in tool output. Do not put it on a command line (it shows in `ps`); use the environment or the client config's `env`.
- An OAuth client's access token lasts an hour and the client renews it; **Settings → API keys → Connected apps** lists the clients and disconnects one at once. Tokens are only issued for this endpoint's public URL, so another MCP server can't use Apex's sign-in to get one.
- The stdio command keeps the key in the client's process environment. The HTTP handler sees it only in the request's `Authorization` header and forwards it to the API.
- Serve it over HTTPS outside your own machine: every request carries a live key.

## Development

```sh
npm run typecheck -w @apex/mcp
npm test -w @apex/mcp      # against a fake Apex
```

`src/index.ts` is the stdio command, `src/handler.ts` the Web handler, `src/server.ts` registers the tools of `src/tools/`, and `src/client.ts` is the REST API client.
