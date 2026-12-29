# @apex/agent-claude-sdk

The Apex agent built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk). It implements the `Agent` interface from `@apex/agent` and is run by the [runner](../runner/), which handles the backend, cancellation, time limits and the scratch directory.

```ts
import { createAgent } from "@apex/agent-claude-sdk";

const models = await createAgent().listModels();
const outcome = await createAgent().run(request, context);
```

`listModels()` asks the SDK which models the installed Claude Code and account offer, with the effort levels each model supports. The worker reports that list to the backend at startup and every minute, which is what the agent model pickers use.

Credentials come from the runner's environment: `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. With both, the run uses the one `AgentRequest.credential` names, or else the API key. A workspace sets its own in Settings → Model secrets, and the runner puts them in its environment in place of its own (the server's environment). Without any, the SDK falls back to the local Claude Code login, which is fine for local testing only.

## The binary

The SDK starts Claude Code's native binary from its platform package (`@anthropic-ai/claude-agent-sdk-<platform>-<arch>`); it never needs Node. `APEX_CLAUDE_PATH` names another copy, for a packaged app that keeps it outside its archive.

## Agent setup

- One SDK `query()` per run, continuing the session's Claude Code session when an earlier run saved one. The run's transcript goes through the SDK's `SessionStore` (`src/transcript.ts`): every entry Claude Code writes is appended to `AgentContext.transcript`, which the worker saves with the Apex session; the next run passes it back as `resume`, `load()` hands the entries to the SDK, and the SDK rebuilds the session in a temporary config folder it removes afterwards. Paths are moved from the old working directory to the new one. Only the messages the transcript doesn't hold go in the prompt (`buildResumePrompt`), after a note that the working directory was set up again.
- Without a transcript to continue (the first run, a fallback runtime's, or one Claude Code refuses before any model request), earlier turns are passed in the prompt (`buildPrompt` in `@apex/agent/history`). Subagent reports older than the latest report message keep only their end there; `get_subagent` returns them in full. A new session's own copy in Claude Code's config folder is deleted after the run, so none pile up in a host's `~/.claude`.
- Model discovery uses a short-lived, tool-less `query()` and returns the SDK's canonical model ids (aliases such as `opus` are folded into the id they resolve to). Names are built from the id ("Claude Opus 5.6"), because with an API key or OAuth token the SDK only says "Opus". With those credentials it also lists only the latest of each family, so `PREVIOUS_MODELS` keeps the version before it available to agents that chose it. Its prompt is a stream that never yields a message, so discovery sends no model request. A string prompt, even `""`, reaches the default model as "(no content)", and runners discover models every minute of every run.
- Runs use adaptive thinking and report `adaptive` as their thinking level.
- Isolated from the host's Claude Code configuration: no settings files, MCP servers or the host's saved sessions.
- No Claude attribution: the `attribution` setting is empty, so commits get no `Co-Authored-By: Claude` line and pull requests no "Generated with Claude Code".
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` unless the runner's environment sets it: besides telemetry and update checks, it stops the extra request on the run's model that Claude Code makes to title every session (the runner titles sessions itself).
- Confinements: `sandbox` and `workdir`.
- Tools in `sandbox` confinement: the full Claude Code preset (shell, files, search, `WebSearch` and `WebFetch`, subagents, notebooks, background tasks, …) with permissions bypassed, because the sandbox is the boundary. `IS_SANDBOX=1` is set so Claude Code accepts this as root. Removed: tools that need a host the worker lacks (cron, wakeups, push notifications, remote triggers, design sync, review findings), and for managers (`builtinSubagents` false) the tools that start Claude's in-process subagents: `Agent`/`Task` and `Workflow`, which runs many at once on the run's model and account.
- Tools in `workdir` confinement (isolation `none`, a plain host process): `permissionMode` is `acceptEdits` with no bypass; a `PreToolUse` hook denies file tools whose paths leave the working directory and `WebFetch` to non-public URLs; shell commands run only in Claude Code's own OS sandbox, with writes kept in the working directory, the host's secrets unreadable, network limited to `APEX_SHELL_ALLOWED_DOMAINS`, and credentials hidden. If that sandbox can't start, the turn is retried without shell tools.
- No cap on model round trips per run (no `maxTurns`); the worker's time limit applies.
- A turn ends with the reply. Claude Code keeps the query open while anything it started in the background still runs (`run_in_background` commands, monitors, background agents) and wakes the model each time one ends, so a test server left running held a finished turn open until the command's time limit, up to two hours, and kept its branch from merging. When a `result` arrives while Claude Code's `background_tasks_changed` level still lists tasks, the run logs them and closes the query: the CLI exits and stops its background tasks as it does. `stopTask()` can't be used, since a string prompt closes Claude Code's input and control requests never reach it. The rest of the stream is read to its end (the CLI gets a couple of seconds before `SIGTERM`) and ignored, and the turn counts as completed with that reply. The system prompt tells the model (`BACKGROUND_TASKS`), so it waits for what it needs before replying.
- In `sandbox` confinement, Claude Code's own sandbox is off (the worker is the sandbox). In `workdir` confinement it is on. Either way the CLI gets a private temp folder per run through `CLAUDE_CODE_TMPDIR`, removed afterwards. Its default, the shared `%TEMP%\claude`, belongs to the host's Claude Code installs; on a machine with Claude Code's Windows sandbox set up, the shell tools failed there with `EPERM` before running anything.
- Works in the scratch directory the worker provides (`context.workdir`).
- Stopping uses `Query.interrupt()`. Aborting the SDK's `AbortController` lets the current turn run to completion first.

Shipped as TypeScript source with no build step; `npm run typecheck -w @apex/agent-claude-sdk` type-checks it. `npm test -w @apex/agent-claude-sdk` runs the real SDK and Claude Code against a scripted Anthropic API on localhost (`tests/background-tasks.test.ts`); it skips where the SDK's Claude Code binary isn't installed for the platform.
