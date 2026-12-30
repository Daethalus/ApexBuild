# @apex/agent-pi

The Apex agent built on the [Pi coding agent SDK](https://pi.dev). It implements the `Agent` interface from `@apex/agent` and is run by the [runner](../runner/), which handles the backend, cancellation, time limits and the scratch directory.

```ts
import { createAgent } from "@apex/agent-pi";

const models = await createAgent().listModels();
const outcome = await createAgent().run(request, context);
```

`listModels()` returns the chat models Pi can actually reach with the worker's credentials (all configured providers, de-duplicated by model id, Anthropic first as in a run), with the provider that serves each one, the thinking levels each model supports and the one a run uses (`medium`, clamped to the model). The agent editor groups the models by that provider. The worker reports that list to the backend at startup and every minute, which is what the agent model pickers use.

Credentials come from the runner's environment, one variable per provider: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY` for OpenCode Go, and so on. A workspace sets its own in Settings → Model secrets (Anthropic's two, OpenAI's API key, and the OpenCode Go key so far), and the runner puts them in its environment in place of its own (the server's environment). Without any, the SDK falls back to the local Pi login, which is fine for local testing only.

Pi also reads `OPENCODE_API_KEY` for OpenCode Zen (provider `opencode`), which bills pay-as-you-go credits and offers models Go doesn't (Claude, GPT). The agent ignores Zen when that variable is its only credential, so the key lists and runs OpenCode Go's models only. A local Pi login to Zen still counts.

A model at one of the user's own **OpenAI-compatible endpoints** comes with the run's request (`AgentRequest.endpoint`): the base URL, the key, and which API it speaks, Responses or Chat Completions. The runtime registers it with Pi as a provider with that one model (`src/endpoint.ts`). It is text-only, at the model's own thinking level, and without a cost, because an endpoint's model list says none of that. `listModels()` doesn't have these models; the runner reads them.

Pi runs inside the runner process and starts no CLI of its own. When it loads, it reads files of its own package (`package.json`, themes, WebAssembly) from beside its code, or from `PI_PACKAGE_DIR` when it is bundled.

## Agent setup

- One SDK `createAgentSession()` per run, continuing the session's Pi session when an earlier run saved one. The session's `SessionManager` appends to Pi's session file at `AgentContext.transcript`, which the worker saves with the Apex session; the next run starts that file from the saved one, with paths moved to its own working directory (`src/transcript.ts`), and sends only the messages it doesn't hold (`buildResumePrompt`). Without a transcript to continue, earlier turns are passed in the prompt (`buildPrompt` in `@apex/agent/history`, which keeps only the end of older subagent reports).
- Compaction is on (Pi's defaults: near the model's context window), since a session now outlives a run.
- Isolated from the host's Pi configuration: no settings files, extensions, skills, prompt templates, themes or `AGENTS.md` files. The configured agent's instructions replace Pi's coding prompt, and the session lives in the worker's scratch directory.
- Confinements: `sandbox` and `workdir`.
- Tools in `sandbox` confinement: every Pi built-in (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, plus `powershell` on Windows), because the sandbox is the boundary. Pi runs tools without approval. `grep` and `find` use `rg` and `fd` and download them into `~/.pi/agent/bin` when they aren't on `PATH`.
- Tools in `workdir` confinement (isolation `none`, a plain host process): the file tools stay, but their operations check every path with `@apex/agent/confine`'s `insideWorkdir`; the shell tools are left out (Pi has no OS sandbox to run them in). `WebSearch` and `WebFetch` are always on; in `workdir` confinement a fetch must pass `isPublicUrl` on every redirect, so only public addresses are reachable. Pi ships no web tools, so the runtime provides them: search uses DuckDuckGo's HTML endpoint and fetch reduces a page to readable text.
- Up to 100 model round trips per run; the worker's time limit also applies.
- A failed model request is retried instead of ending the run: Pi's auto-retry waits about 5 s, 10 s, 20 s, 40 s and then a minute each, twelve retries in a row (about nine minutes) before giving up; a request that goes through starts the count over. That covers a per-minute rate limit — a provider's 429 ("Rate limit exceeded", OpenCode Go's `RateLimit.Exceeded`) no longer fails the run after a few seconds. Each wait is jittered by up to a quarter (`pacedRetries` in `src/retry.ts`): every run on a worker uses the same provider key, so a throttle hits several runs at once, and with a fixed schedule they would all retry at once and be throttled together again. Limits that waiting cannot clear (OpenCode Go's usage limits, quota and billing errors) still fail at once, because Pi doesn't retry those. The agent panel says `Rate limited; retrying in 40s (4/12)` while it waits.
- Under those retries, Pi also repeats the HTTP request itself (`retry.provider` in `RETRY_SETTINGS`, off in Pi by default): twice, on a 408, 409, 429 or 5xx, waiting what the provider's `retry-after` header asks, up to 20 s. A short throttle is waited out exactly as long as the provider said, without restarting the turn; these waits don't show in the agent panel, because Pi reports nothing while it waits. A longer `retry-after` fails the request with Pi's "Server requested 45s retry delay" and goes to the retries above, which wait at least that long (up to their minute). A provider asking for more than all of them together (about nine minutes) is a quota or usage limit, not a throttle: the run fails at once and says so. That matters because Pi's rewording keeps the SDK's message but not the error's type, so OpenCode Go's `GoUsageLimitError` would otherwise look like a throttle. Session titles (`complete()`) get the HTTP-level retries too; they have no session to retry them.
- Stopping uses `session.abort()`, which also aborts in-flight tool calls. The session is disposed as a fallback if aborting does not settle.
- Model ids are Pi's Anthropic catalog ids (for example `claude-opus-5-5`), which match the models the app's runtime catalog offers. Anthropic is preferred; if it has no credential, another configured Pi provider that offers the same id is used.
- Model discovery uses the same isolated `ModelRuntime` as a run (`modelsPath: null`), so it reflects the worker's environment rather than the host's `models.json`.
- Pi's built-in model list is frozen at its release, so the runtime also loads the newer catalog pi.dev publishes for each provider that has credentials (`src/model-runtime.ts`). New models and renames then show up without a Pi update; OpenCode Go adds models every few days. Only the first runtime in a runner process asks pi.dev, waiting at most 3 s; the model reports, the run and its title reuse that answer. When pi.dev can't be reached, Pi's built-in list is used. Pi only adds and updates models this way: one a provider retired stays listed until Pi is updated. Set `PI_OFFLINE=1` to turn the fetch off. The tests run with it set (`tests/offline.ts`), except the catalog tests, which use a local stand-in for pi.dev.
- The session reports its thinking level to the backend, so the agent panel shows whether Pi is thinking at `medium` or another level.

Shipped as TypeScript source with no build step; `npm run typecheck -w @apex/agent-pi` type-checks it.
