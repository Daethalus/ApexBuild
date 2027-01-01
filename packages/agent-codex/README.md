# @apex/agent-codex

The Apex agent built on the [OpenAI Codex SDK](https://developers.openai.com/codex/sdk). It implements the `Agent` interface from `@apex/agent` and is run by the [runner](../runner/), which handles the backend, cancellation, time limits and the scratch directory.

```ts
import { createAgent } from "@apex/agent-codex";

const models = await createAgent().listModels();
const outcome = await createAgent().run(request, context);
```

The SDK embeds the Codex agent harness exactly as the Claude Agent SDK embeds Claude Code: it starts the Codex binary installed with `@openai/codex` (a native package for each platform) and speaks its JSONL event protocol. The runner never calls `codex` itself, and no command-line flags are built outside the SDK.

`listModels()` returns the models this worker can reach: Codex's OpenAI catalog when the worker has OpenAI credentials, then OpenCode Go's chat models when it has a Go key, de-duplicated by id. Each model carries the reasoning (effort) levels it accepts. The worker reports the list at startup and every minute, which is what the agent model pickers use.

`APEX_CODEX_PATH` names the binary to start instead, for a packaged app that keeps the platform package outside its archive. Codex starts the MCP bridge to the platform tools with the runner's own `process.execPath`; under Electron the bridge gets `ELECTRON_RUN_AS_NODE=1`.

## Credentials

From the runner's environment, one variable per provider. A workspace sets them in Settings → Model secrets, and the runner puts them in its environment in place of its own (the server's environment).

| Provider | Variables | Serves |
| --- | --- | --- |
| OpenAI | `OPENAI_API_KEY` | OpenAI models, billed to the API account. |
| OpenAI | `CODEX_AUTH_JSON` | OpenAI models, billed to a ChatGPT plan. The contents of `~/.codex/auth.json` after `codex login` (set `cli_auth_credentials_store = "file"` first if the login went to the OS keyring). |
| OpenCode Go | `OPENCODE_API_KEY` | OpenCode Go's models, through its OpenAI-compatible Responses endpoint. |

- When both OpenAI secrets are set, the run uses the one `AgentRequest.credential` names. Without it the API key wins: the SDK passes it as `CODEX_API_KEY`, which Codex prefers over `auth.json` — the same rule Claude Code follows for an API key over an OAuth token.
- The ChatGPT sign-in is seeded into a private `CODEX_HOME` per run (`auth.json`, mode 600). Codex refreshes it in place before it goes stale (about a week), which rotates the refresh token, so the runtime sends the refreshed file back to the backend (`AgentContext.saveSecret`) and the workspace keeps working without re-pasting it. Only one run at a time should use a given sign-in: concurrent refreshes can invalidate each other. API keys are the recommended choice for shared workspaces.
- Without either, the computer's own `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`) counts, as in the desktop app. The run works on a copy; a sign-in Codex refreshed goes back to that file, in one step, if it still holds what the run started with.

OpenCode Go is configured as a Codex model provider in the run's `config.toml`:

```toml
[model_providers.opencode-go]
name = "OpenCode Go"
base_url = "https://opencode.ai/inference/go/openai/v1"
env_key = "OPENCODE_API_KEY"
wire_api = "responses"
```

A model id both providers serve runs on OpenAI when OpenAI credentials exist; otherwise Go serves it too (Console translates OpenAI ids), and Go serves the models only it lists. Go's model list comes from `GET https://opencode.ai/inference/go/v1/models` (cached for ten minutes, with a short fallback list when it can't be read), filtered to chat models Go covers.

An **OpenAI-compatible endpoint** of the user's (Settings → Model secrets) isn't in the environment and `listModels()` doesn't know it: the runner reads its models, and a run on one brings the URL, the key and the service's model id in `AgentRequest.endpoint`. It becomes a model provider of its own:

```toml
[model_providers.openai-compatible]
name = "OpenAI-compatible API"
base_url = "https://openrouter.ai/api/v1"
env_key = "OPENAI_COMPATIBLE_API_KEY" # left out for a service without a key
wire_api = "responses"
```

The key is only in the Codex process's environment, which its shell commands don't get. The service must have the Responses API: Codex no longer speaks Chat Completions (`wire_api = "chat"`), so the pickers offer only endpoints set to Responses. Command Code and Vercel Token Pass are configured the same way, with the headers the service wants as `http_headers`, and only their models with the Responses API are offered.

## Agent setup

- One SDK thread per run, continuing the session's Codex thread when an earlier run saved one. Codex writes the thread's rollout under `$CODEX_HOME/sessions`; the runtime keeps `AgentContext.transcript` in step with it (header line with the thread id and the rollout's path, then the rollout's lines), so the worker saves it with the Apex session. The next run restores the rollout to the same relative path in its new, private `CODEX_HOME`, with paths moved to the new working directory, and `resumeThread` continues it. Only the messages the rollout doesn't hold go in the prompt (`buildResumePrompt`). A transcript Codex can't resume starts a new thread from the text history, and so does a run that signs in with another model secret than the one that wrote it: OpenAI encrypts the reasoning in it for that account.
- Without a transcript to continue (the first run, another runtime's), earlier turns are passed in the prompt (`buildPrompt` in `@apex/agent/history`). Subagent reports older than the latest keep only their end there.
- Each run gets its own `CODEX_HOME` under the runner's temp directory, removed afterwards. It holds `config.toml`, the agent's instructions and `auth.json`; of a host's `~/.codex` only the sign-in is used.
- Isolated from the host's Codex configuration: no user config, skills, AGENTS.md files, apps, hooks, memories or saved sessions (`skills.bundled.enabled = false`, `project_doc_max_bytes = 0`, `features.apps = false`, `features.hooks = false`, `history.persistence = "none"`).
- The configured agent's instructions replace Codex's own prompt through `model_instructions_file` (with the environment text after them), so the agent owns its system prompt as it does on Claude Code and Pi.
- Confinements: `sandbox` only. In `workdir` confinement (a plain host process, isolation `none`) Codex's sandbox can't keep file reads and private network addresses inside the working directory, which the `workdir` contract requires, so the run goes on with the agent's next model whose runtime can. Codex needs a sandbox isolation (`container` or `vm`).
- In a sandbox: Codex's own sandbox is off (`sandbox_mode = "danger-full-access"`, approvals `never`), because the sandbox is the boundary. The full Codex toolset is available: shell, patches, plans, web search (OpenAI provider), image viewing and native subagents. For managers (`builtinSubagents` false) subagents are off (`agents.enabled = false`).
- The platform tools (tasks, knowledge, subagents, files, …) reach Codex over MCP: the runtime writes a small stdio MCP server into `CODEX_HOME` and Codex starts it. It forwards each `tools/call` to a loopback HTTP listener in the runner, which runs the `AgentTool` with the run's abort signal. This is the SDK's supported extension point; Codex has no in-process tools.
- Web search is `live` on OpenAI and `disabled` elsewhere: OpenCode Go's Responses endpoint doesn't host OpenAI's search tool, and a user's own may not. There, the shell still reaches the network inside a sandbox.
- Model round trips are Codex's own loop; the worker's time limit applies. Codex retries failed HTTP requests itself (`request_max_retries`), and a stream error that it reconnects is logged, not failed.
- Stopping aborts the SDK's turn signal, which kills the Codex process and the tools it started.
- A missing or rejected credential is reported with a pointer to Settings → Model secrets, before the reply starts, so the run can go on with the agent's next model. A model Codex's catalog doesn't know (every Go model) logs its metadata warning; runs continue.
- Works in the scratch directory the worker provides (`context.workdir`).
- `complete()` (session titles) runs a one-shot thread in a throwaway directory with the title instructions as its prompt, read-only and without tools, web search or subagents.

Shipped as TypeScript source with no build step; `npm run typecheck -w @apex/agent-codex` type-checks it. `npm test -w @apex/agent-codex` runs the runtime against a scripted Responses API on localhost, with the real SDK and Codex binary (tests skip where the binary isn't installed for the platform).
