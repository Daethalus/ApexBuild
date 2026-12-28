# @apex/provider-local

Starts one runner process per run on this machine, each with a working directory and a temp directory of its own.

```ts
import { createLocalProvider } from "@apex/provider-local";

const provider = await createLocalProvider({ runnerEntry, sandboxRoot, owner, denyRead, env, log });
```

**Isolation: `none`.** A runner and its agent run as this process's OS user and can see the machine's files, processes and network. The runner therefore runs the agent guarded: file tools stay inside the working directory, shell commands run only inside the runtime's OS sandbox (or not at all), fetches reach public addresses only, and secret files are denied. That is policy inside the agent runtimes, not isolation.

**`sandboxed: true`** (an external worker's `APEX_LOCAL_SANDBOXED=true`) is for a machine that is itself a sandbox: a container or VM that holds this worker and nothing else. The provider then declares isolation `container`, so agents run with full permissions and can read anything the worker can, including its token. The server's own worker never sets it, because the database and keys are on its machine.

## The runner

`runnerEntry` is the file to start: `src/index.ts` of `@apex/runner` in a checkout, or its bundled `.js` in a packaged app. It runs with `process.execPath`. Under Electron that is the app's own binary, so the runner (and only it) gets `ELECTRON_RUN_AS_NODE=1`; the runner takes the variable out of its environment before any agent starts.

Its environment is an allowlist (`src/env.ts`), not this process's environment. The run token goes on stdin. A packaged app also sets where the runtimes' files are, outside its asar archive:

| Variable | Meaning |
| --- | --- |
| `APEX_CLAUDE_PATH` | Claude Code's binary, `@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude[.exe]` |
| `APEX_CODEX_PATH` | Codex's binary, `@openai/codex-<platform>-<arch>/vendor/<triple>/bin/codex[.exe]`, with the rest of `vendor/<triple>` beside it |
| `PI_PACKAGE_DIR` | The folder of `@earendil-works/pi-coding-agent`, when Pi is bundled into the runner |

## Directories

```text
<sandboxRoot>/<owner>/<runId>.<attempt>/
  work/   the agent's working directory (cwd, APEX_AGENT_WORKDIR)
<os temp>/apex-<hash of sandboxRoot>/XXXXXX/
          TMP, TEMP and TMPDIR for the runner and everything it starts
```

The temp directory is in the system's because its path must be short: Claude Code's OS sandbox on Linux keeps Unix sockets in it and fails when `TMPDIR` is longer than about 70 characters, which leaves a guarded agent without a shell.

`destroy` kills the process tree, waits for it to exit and removes both directories, with retries. One left behind by a crash is swept at a later start, once it is older than 25 hours.

`npm test -w @apex/provider-local` runs the contract tests of `@apex/provider/testing` against the fake runner in `tests/fixtures/runner/`, plus this provider's own.
