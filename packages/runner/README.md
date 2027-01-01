# @apex/runner

Runs one agent turn for one run, reports it to the server, then exits. A short-lived process: it only makes outbound HTTP requests to the server and is never reached by browsers.

## How it runs

[The worker](../worker/) in the server claims queued runs and starts this package's entry, `src/index.ts`, for each through [the local provider](../provider-local/). A packaged app bundles the entry into one `.js` file and starts that instead. Under Electron the runner is the app's binary acting as Node (`ELECTRON_RUN_AS_NODE=1`); the first thing it does is take that variable out of its environment, so no command an agent runs inherits it.

The runner uses the **git CLI, version 2.31 or newer**, for the network operations on repositories. It must be on the machine's `PATH`. At startup the runner checks `git --version`; when git is missing it offers no git tools and tells the agent so.

Agent credentials may be in the server's environment; the local provider passes them to its runners (`MODEL_CREDENTIAL_ENV` in `protocol/src/model-secrets.ts`). `ANTHROPIC_API_KEY` serves Claude Code and Pi; `OPENAI_API_KEY` (or a `CODEX_AUTH_JSON` ChatGPT sign-in) serves Codex and Pi; `OPENCODE_API_KEY` serves Pi and Codex's OpenCode Go provider. Without one, the Claude Agent SDK falls back to your local Claude Code login, Codex to your local `~/.codex/auth.json` and Pi to your local Pi login.

Users can bring their own model credentials instead (Settings → Model secrets: a Claude Code OAuth token or Anthropic API key, an OpenAI API key or ChatGPT sign-in, an OpenCode Go key). They come with the run's assignment, and the runner sets them in its environment before any runtime runs. (It loads the runtimes' code before it fetches the job, because importing them can take a while and fetching the job starts the run's lease; the SDKs read credentials per request, not at import.) For each provider a workspace configured, the runner first clears its own credentials for that provider (`replaces` in `protocol/src/model-secrets.ts`), so the workspace's always win; other providers keep the runner's.

A user can have several secrets for a provider. The assignment then has all those each runtime can use, best first (`secretChoices`), and the runner tries a runtime with the next one when it fails before replying ([Model secrets](../../docs/architecture.md#58-model-secrets)). After the last one it goes on with the agent's next model; the assignment has them in the order to try them ([An agent's models](../../docs/architecture.md#511-an-agents-models)).

A secret can also be for an OpenAI-compatible service at a URL of its own. Those don't go into the environment: the one a run's model is at goes to the runtime with the request (`AgentRequest.endpoint`), and the assignment has all of the user's in `modelEndpoints`. The runner reads their models (`GET <base URL>/models`, `src/model-endpoints.ts`) and reports them apart from the runtimes' (`endpoints`), for their owner only. Command Code and Vercel Token Pass work the same way, at addresses ApexBuild knows (`MODEL_SERVICES`); the runner adds what such a service wants in every request, like the session's id for Command Code.

## Protocol

The local provider (`provider-local/`) gives the runner `APEX_BACKEND_URL` and `APEX_RUN_ID` in its environment, and the run token on stdin (it sets `APEX_RUN_TOKEN_STDIN=1` to say so), then talks to the backend with `Authorization: Bearer <token>`. When starting a runner by hand, put the token in `APEX_RUN_TOKEN` instead. `APEX_AGENT_WORKDIR` (optional, see below) sets where the agents work.

| Request | Purpose |
| --- | --- |
| `GET /api/runner/runs/:id` | Fetch the assignment: prompt, history and the agent to run |
| `POST /api/runner/runs/:id/events` | Report progress as batches of sequenced events, retried safely; heartbeats keep the run's lease alive. Every 10 s a batch also carries the runner's `health` (memory, OOM kills, event-loop stalls, disk) |
| `POST /api/runner/runs/:id/runtimes` | Report the models each runtime offers, at startup and every minute |
| `POST /api/runner/runs/:id/issues` | Report a run issue the backend can't see (lost backend, run closed under the runner, crash, OOM kills), also after the run closed |
| `POST /api/runner/runs/:id/git/access` | Get a repository's URL and a token for one clone, fetch or push |
| `POST /api/runner/runs/:id/git/state` | Remember the repositories and branches a session works on |
| `GET /api/runner/runs/:id/commands` | Server-Sent Events stream of commands (`cancel`) |
| `GET /api/runner/runs/:id/transcript` | Download the runtime transcript the assignment's `resume` continues (gzip) |
| `PUT /api/runner/runs/:id/transcript?runtime=<id>&secret=<id>` | Save the run's own transcript (gzip), every 2 minutes while it changes and once more at the end, with the model secret it was written with |
| `POST /api/runner/runs/:id/model-secrets/:name` | Write back a secret a runtime refreshed (Codex's ChatGPT sign-in) and its id, if the run was given it |

The wire types live in the shared `@apex/protocol` package (`protocol/src/runner.ts`, plus the message, tool and agent shapes in `protocol/src/sessions.ts`), which the server and the web app import too. The server validates every event it receives: update its validation when you add or change an event.

The runner reports the models each runtime offers as soon as it starts and then once a minute. The backend combines the fresh reports from all runners and serves them from `GET /api/runtimes`, so the agent model pickers follow the runners' environment (SDK version, credentials and configured providers) instead of a hard-coded list. A runtime without a fresh report keeps its last reported models, or its built-in models if it was never reported.

A runner only runs for a job, so the backend also dispatches **model checks**: `GET /api/runner/runs/:id` answers `{ discovery: { discoveryId, modelSecrets, modelEndpoints? } }` instead of `{ assignment }`, and the runner sets the workspace's model secrets, reports every runtime's models and the endpoints' once and exits without running an agent. Checks fill the catalog before the first run and after a model secret changes.

Started as `model-usage <provider>` the runner has no job, backend or token: it reads the plan limits of this computer's own sign-in for the desktop app's server and answers over IPC (`src/computer-usage.ts`, [Local mode](../../docs/architecture.md#53-local-mode)).

## Session transcripts

Each runtime keeps its SDK session in a file (`AgentContext.transcript`) in a directory of the runner's, outside the agent's working directory. The runner saves it every two minutes when it changed and once more after the reply, alongside the final git push, so the next run, or a retry of a stopped one, continues the session instead of starting over. Nothing is saved before the reply starts. When the assignment has `resume`, the saved transcript is downloaded before the agent starts and given to the runtime that wrote it; a fallback runtime starts a new session from the text history.

## Git repositories

When the workspace has repositories, the assignment carries a `git` block: the session's work branch, the commit identity, and the repositories to restore. The runner clones them into the agent's working directory before the agent starts, opens them again on the next turn, and finalizes them after the reply:

- `clone_repository`, `fetch_repository` and `push_repository` are runner tools offered next to the platform tools. They ask the backend for the URL and a token (`git/access`) before every network operation and keep nothing between them.
- The agent's shell has no git credentials: the runner sets `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` and an empty credential helper in the agent's environment. Its `git` can do local work (status, diff, commit, switch, rebase), while fetch and push go through the tools.
- The runner never pushes a repository's default branch and never force-pushes. Each session works on a branch of its own (`apex/<first 8 characters of the session id>` unless the agent names another).
- When a run ends, finalize commits leftovers, moves changes made on the default branch to the session branch, pushes it, and reports `git/state`. This also happens after a cancel or timeout, with its own budget, unless the backend already closed the run.
- The working directory may still hold the session's clones from its last run (`src/git/existing-clone.ts`). They are brought up to date and nothing that exists only there is dropped; what is no usable clone any more is moved to `./name.old` and cloned again. A new clone gets its name once it is complete.
- Every command the runner runs in a clone is no-shell and uses the safe environment from `@apex/git` (no inherited `GIT_*`, no credential helper, protocols limited to HTTPS plus `APEX_GIT_ALLOWED_PROTOCOLS`, no hooks or fsmonitor). `checkClone` refuses a `.git` that is a link or file, alternates (but for the copy below), a `remote.origin.url` that differs, and config that could run code. `core.hooksPath` (husky) is allowed: the safe environment replaces it.

- When the worker has a copy of the repository (`APEX_REPOSITORY_COPIES`, set by the provider; [runtimes.md §5](../../docs/runtimes.md)), a new clone borrows from it with `--reference` and downloads only the rest (`src/git/copies.ts`). The copy is checked first: with a damaged one git would start processes without end.
- When the workspace's image has the repository ready (`APEX_PREPARED_WORKSPACE`, set by the provider; [runtimes.md §4](../../docs/runtimes.md)), a new clone takes over its files with their times, and git writes only what changed since (`src/git/prepared.ts`). So the agent builds on from the image's build output. If that fails, it is an ordinary clone.

After the final push every run reports what its working directory holds that exists nowhere else (`workspace` in `run-finished`, `src/workspace-state.ts`). The check has 30 seconds, never fails a run, and counts what it can't tell as something. The server decides by it how long the files are kept. With it goes from which of the worker's copies the clones there borrow, so that none of those is deleted.

To create tokens, see the GitHub fine-grained token page and GitLab's project or group access token page; the app's Workspace → Repositories shows the required scopes. The tests use real git and a stub backend:

```sh
npm test -w @apex/runner
```

`APEX_GIT_ALLOWED_PROTOCOLS=https,file` is set by the tests so they can use local bare repositories.

## Agents

The runner doesn't contain an agent. It runs any implementation of the `Agent` interface from `@apex/agent` (`agent/src/index.ts`), currently the Claude Agent SDK agent in `@apex/agent-claude-sdk` (`agent-claude-sdk/`), the Codex SDK agent in `@apex/agent-codex` (`agent-codex/`) and the Pi agent in `@apex/agent-pi` (`agent-pi/`), each with its own README. The runtime ids they answer to are the ones in the backend's runtime catalog.

Each agent also implements `listModels()`, which returns the models its SDK and credentials can reach, with the thinking or effort levels each one supports. The runner calls it at startup and every minute and reports the results to the backend; the backend uses them to build the runtime and model pickers.

The runner owns everything around the run: fetching the assignment, cancellation and the time limit, the directory the agent works in, and turning the agent's output into protocol events (`src/output.ts`). The local provider sets `APEX_AGENT_WORKDIR` to the sandbox's own directory, so runs from a worker don't use a scratch directory. Starting the runner by hand, the directory is a fresh scratch directory by default (deleted afterwards); set `APEX_AGENT_WORKDIR` to give agents a fixed one instead, created if missing and kept after the run. The agent only writes the reply (reasoning, text, tool calls) and progress for the agent panel, and returns an outcome. When the run is stopped, the runner closes the reply at once and ignores anything the agent writes after that.

To run a different agent, add a package that exports `createAgent(): Agent`, then register it in `src/runtimes.ts` and in the backend's runtime catalog. The agent's `listModels()` supplies the models the agent editor offers for it.
