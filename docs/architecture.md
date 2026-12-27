# ApexBuild architecture

ApexBuild is the thin successor of ApexAgent. This document is the contract
between everyone working on it. If the code has to differ from it, change this
document in the same commit and say so.

ApexAgent (the `apexagent` repository) is the reference for behavior and UI.
It is read-only: copy from it, never edit it.

## 1. Goals

1. A desktop app that works with no server and no internet connection of its
   own. API, database, worker and MCP server ship inside it.
2. The same code also runs online as one server, used from a browser or from
   the desktop app.
3. Deploying the online version is one container and one volume. There is no
   separate worker, database or MCP service to set up, and no required
   environment variable.
4. The UI looks and behaves exactly like ApexAgent's: same layout, styles,
   components and texts. Only removed features disappear, and the product name
   becomes ApexBuild.

"No internet" is about the app itself. An agent still calls its model
provider, and git still calls its remote.

## 2. One process

```text
apps/desktop (Electron) ──starts──▶ apps/server ◀── browser
        │                             │  Hono HTTP API, SSE
        └── window on the server URL  │  SQLite file
                                      │  static files of apps/web
                                      │  MCP endpoint at /mcp
                                      │  worker loop (in process)
                                      └──▶ runner: one child process per run
```

The runner stays a child process that talks to `/api/runner/*` over HTTP with
its run token, as in ApexAgent. The worker loop runs inside the server process
and uses `/api/worker/*` over loopback with a token generated at each start.
Keeping that protocol lets us add external workers or OCI sandboxes later.

| Mode (`APEX_MODE`) | Used by | Listens on | Sign-in |
| --- | --- | --- | --- |
| `local` | the desktop app | `127.0.0.1` only | automatic, one owner account |
| `server` (default) | the online version | `0.0.0.0` | accounts, as in ApexAgent |

## 3. Repository layout

npm workspaces: `packages/*` and `apps/*`. Node 24. ES modules. TypeScript
source is run directly by Node in development (`exports` point at `./src`), so
use only erasable syntax and `.ts` import extensions in Node packages.

| Path | npm name | What |
| --- | --- | --- |
| `packages/protocol` | `@apex/protocol` | Wire types, trimmed of removed features |
| `packages/agent`, `agent-claude-sdk`, `agent-codex`, `agent-pi` | `@apex/agent…` | Agent runtimes |
| `packages/git` | `@apex/git` | Git helpers |
| `packages/runner` | `@apex/runner` | Runs one agent turn |
| `packages/provider`, `provider-local` | `@apex/provider…` | Sandbox contract and the local provider |
| `packages/worker` | `@apex/worker` | Worker loop, as a library |
| `packages/mcp` | `@apex/mcp` | MCP server: HTTP handler and stdio command |
| `apps/server` | `@apex/server` | API, database, everything in one process |
| `apps/web` | `@apex/web` | Vite + React single-page app |
| `apps/desktop` | `@apex/desktop` | Electron app |

## 4. Removed features

Not ported, with their tables, routes, screens, tools, texts and tests:

- Deployments: `deploys`, deploy gateway, tickets, branch deploys, deployed MCP
  servers, `.apex/deploy.yaml`.
- Artifacts: `builds`, `build_artifacts`, public build links, `.apex/build.yaml`.
- Executor (executor.sh). **Connectors and environment variables stay.**
- Sandbox images, session disks, and the Railway, Firecracker, BoxLite and
  Podman providers.
- Several workers: the Workers and Worker metrics pages, priority, drain,
  dismissals, metrics history.
- The per-agent "sandbox" choice and run routing by sandbox. Every run is
  claimable by the built-in worker. A run must never wait for a sandbox.
- S3 file storage. Files are stored in the data directory.
- Data backfills from older ApexAgent versions.

Protocol modules that go: `deploy-gateway`, `deploys`, `deploy-mcp`,
`executor`, `builds`, `images`, and `configs`, which only read their YAML
files. `RepositoryBranchesResponse` goes too: only the deploy and build dialogs
listed branches. `workers` keeps only `RuntimeAvailability`. The runner no
longer reports the state of its working directory at the end of a run, which
only served session disks. All other modules keep their type and field names,
minus fields that only served a removed feature.

The MCP tools `list_workers` and `dismiss_worker` go with the Workers page. The
standalone MCP HTTP service goes too: the server mounts the handler at `/mcp`,
and at `/.well-known/oauth-protected-resource` for the OAuth metadata.

Everything else stays: sessions and chat, subagents, tasks, agents, inbox,
workflows, knowledge, director, repositories, git access, GitHub App, pull
requests and merge queue, connectors, environment variables, model secrets and
usage, members, API keys, MCP and its OAuth sign-in, notifications.

## 5. Server contract

### 5.1 Environment

Every variable is optional.

| Variable | Default | Meaning |
| --- | --- | --- |
| `APEX_MODE` | `server` | `local` or `server` |
| `APEX_DATA_DIR` | `./data` | Everything the server stores |
| `APEX_HOST` | by mode (§2) | Address to listen on; ignored in `local` mode |
| `APEX_PORT` | `3000` | `0` picks a free port |
| `APEX_PUBLIC_URL` | none | The URL in a browser, when behind a proxy |
| `APEX_WEB_DIR` | the built `apps/web/dist` | Static files to serve |
| `APEX_LAUNCH_TOKEN` | none | `local` mode: secret for the automatic sign-in |
| `APEX_RUNNER_ENTRY` | the runner of this checkout or build | The runner's entry script, run with `process.execPath` |
| `APEX_WORKER_SLOTS` | `4` | Runs at once; `0` starts no worker |
| `APEX_SECRETS_KEY` | generated | 32 bytes in base64; overrides `secrets.key` |

The server's environment also reaches the agent runtimes, through the allowlist
in `packages/provider-local/src/env.ts`: model credentials, proxy settings, and
`APEX_CLAUDE_PATH`, `APEX_CODEX_PATH` and `PI_PACKAGE_DIR` (§7).

Data directory: `apex.db`, `secrets.key` (generated on first start, mode
0600), `files/`, `sandboxes/`. A run's temp directory is in the system's temp
folder instead, because Claude Code's sandbox needs a short path.

### 5.2 Start and stop

When it is ready the server prints one line to stdout:

```text
APEX_READY {"url":"http://127.0.0.1:47800"}
```

If it was started with an IPC channel it also sends
`{ "type": "ready", "url": "…" }`. It stops cleanly on SIGINT, on SIGTERM and
on the IPC message `{ "type": "shutdown" }`: it ends its runs, closes the
database and exits 0. It does the same when the IPC channel closes, so it
never outlives the process that started it. A failed start prints the reason to stderr and exits 1.

### 5.3 Local mode

- The first start creates the owner account (a server admin). No password.
- `GET /api/auth/local?token=<APEX_LAUNCH_TOKEN>` sets the session cookie and
  redirects to `/`. A wrong or missing token is a 403. Without
  `APEX_LAUNCH_TOKEN` the route is a 404.
- Requests whose `Host` isn't `127.0.0.1:<port>` or `localhost:<port>` are
  refused, against DNS rebinding. ApexAgent's cross-site check stays, in both
  modes.

Cookies are `Secure` with the `__Host-` prefix only when `APEX_PUBLIC_URL` is
https.

### 5.4 HTTP API

Paths, bodies and responses are ApexAgent's. Route handlers keep the Web
standard signature `(request, { params: Promise<…> }) => Response` and are
mounted on Hono, so they can be ported almost unchanged. `next/headers` is
replaced by a request context in `AsyncLocalStorage`.

ApexAgent's pages loaded some data on the server. The web app gets it from
these instead (new routes marked *new*):

| Request | Response |
| --- | --- |
| `GET /api/auth/me` | as before; 401 when signed out |
| `GET /api/auth/options?next=<path>` *new* | `{ mode, canRegister, providers }`: what `AuthScreen` takes. Public. |
| `GET /api/overview` | as before |
| `GET /api/knowledge` | as before |
| `GET /api/knowledge/:slug` *new* | `{ article }`: a built-in article, as `knowledge/[slug]/page.tsx` loads it; 404 otherwise |
| `GET /api/registration/invites/preview?token=` *new* | `{ preview }`, or `{ preview: null }` for a dead link. Public. |
| `GET /api/oauth/authorize?<query>` *new* | `{ appName, params, target }`, or 400 `{ error }`. Public. |
| `GET /api/workspaces/:workspace/access` *new* | `{ workspaceId, role }`; 404 when unknown or not a member |

An unknown `/api/*` path is a JSON 404. Any other GET without a matching file
returns `index.html`.

### 5.5 Database

SQLite through Node's built-in `node:sqlite` and Drizzle. No native module, so
the same code runs in Node and in Electron. WAL mode, foreign keys on, busy
timeout set.

- `db()`, `Db` and `Tx` keep their names and stay asynchronous.
- One process owns the file. All writes go through one connection behind an
  in-process mutex; a transaction is `BEGIN IMMEDIATE` and holds the mutex
  until it ends. Reads outside a transaction use a second connection, so they
  never see uncommitted data.
- Using `db()` to write inside a transaction would deadlock. It must fail with
  a clear error instead.
- Because write transactions are serialized, `FOR UPDATE`, `SKIP LOCKED` and
  advisory locks are dropped. A transaction must not wait for the network.
- `signal(tx, …)` and `watch(…)` keep their API. They are an in-process event
  hub, and a signal is delivered only after its transaction commits.
- Column types: uuid is text with an application default; timestamps are
  integer milliseconds in `timestamp_ms` mode; enums are text with `enum`;
  jsonb and arrays are text in `json` mode; booleans are integers.
- Knowledge search uses FTS5.
- Migrations are generated by drizzle-kit into `apps/server/drizzle`, start
  from one new baseline, and are applied at startup.

## 6. Web contract

A static single-page app: Vite, React, React Router (history mode), Tailwind 4.
Same origin as the API, so requests use relative URLs.

- Components are copied from ApexAgent with their markup and classes unchanged.
- `@/lib/navigation` and `@/lib/link` replace `next/navigation` and
  `next/link` with the same API, so component code barely changes.
- URLs are the same as ApexAgent's, including its redirects.
- Nothing is loaded from another host: fonts, icons, syntax highlighting, math
  and diagrams are bundled.
- `vite dev` proxies `/api` and `/mcp` to the server on port 3000.

## 7. Desktop contract

- The main process starts the server as a child process in `local` mode, with
  Electron's own binary as Node (`ELECTRON_RUN_AS_NODE=1`), its data directory
  under Electron's `userData`, and a fresh launch token.
- It uses the same port on every start (47800, or the next free one, which is
  then remembered). The page's origin includes the port, and preferences and
  MCP client settings depend on it.
- The window opens `/api/auth/local?token=…` on that server, again when the
  local page lands on `/login`.
- It stops the server with the shutdown message, and kills its process tree
  after 10 seconds. It gives the server the login shell's `PATH` and no
  inherited `APEX_*`, `ELECTRON_*` or `NODE_OPTIONS` variables.
- The user can instead connect to an online ApexBuild server by URL. The window
  then opens that server's own web app. The choice is remembered and can be
  changed from the application menu.
- Pages run with context isolation, sandbox and no Node integration. A remote
  server's page gets no access to the machine through the preload script.
- Links to other origins open in the system browser. A sign-in the server
  starts (a redirect to a provider whose `redirect_uri` is on the server,
  GitHub's App pages, or a redirect from an `/api/` route) stays in the window
  until it returns, because its callback needs the window's cookies.
- In the packaged app the server and the runner are bundled JavaScript (ES
  modules), and the agent runtimes' native binaries are outside the asar
  archive: `resources/server/index.js` (from `apps/server/dist`, with
  everything it reads at run time, such as `drizzle/`), `resources/web` (from
  `apps/web/dist`) and `resources/runner/index.js` (from
  `packages/runner/dist`; packages it doesn't bundle are copied to
  `resources/runner/node_modules`). The app sets `APEX_CLAUDE_PATH` and
  `APEX_CODEX_PATH` to those binaries, and `PI_PACKAGE_DIR` to Pi's package
  folder, in the server's environment.
- `ELECTRON_RUN_AS_NODE` must not reach the commands an agent runs: the server
  and runner remove it from those environments, and set it only when they start
  `process.execPath` as Node.

## 8. Online deployment

```sh
docker run -p 3000:3000 -v apexbuild:/data ghcr.io/…/apexbuild
```

The first account to register becomes the server admin, and registration then
closes unless an admin opens it. Agents run in the same container in guarded
mode until OCI sandboxes exist, so an online server is for people who trust
each other. With the command above they have no shell, and Codex doesn't run:
§10 lists the options a container needs for that.

## 9. Plan

| Wave | Work |
| --- | --- |
| 1 | In parallel: `packages/*`; the server's foundation and import of its modules; `apps/web`; `apps/desktop` |
| 2 | Server areas finished and tested, in parallel, on the merged result |
| 3 | End to end: a run in the packaged desktop app, the container, review against ApexAgent |

In wave 1 each agent commits only inside its own directories. The packages
agent alone owns the root files (`package.json`, `package-lock.json`,
`tsconfig` base, `.gitignore`) and `packages/`.

## 10. Guarded mode

The local provider isn't a sandbox (isolation `none`), so the runner asks the
runtimes for the confinement `workdir`: no writes outside the working directory
and the run's temp folder, no reads of the home directory or `APEX_DENY_READ`,
no credentials in shell commands, no private network addresses. A runtime that
can't keep that on a host works without a shell or refuses the run; it never
runs commands unconfined. Shell commands reach the sites in
`APEX_SHELL_ALLOWED_DOMAINS` (default: npm, PyPI and GitHub) and no others.

| Host | Claude | Codex | Pi |
| --- | --- | --- | --- |
| macOS | files, shell ◇ | files, shell ◇ | files ◇ |
| Linux that allows user namespaces | files, shell ✓ | files, shell ✓ | files |
| Ubuntu 24.04 as installed | files ✓ | refuses ✓ | files |
| Windows | files; shell only if Claude Code's sandbox is set up ◇ | refuses ◇ | files ◇ |
| Docker, default options | files; shell is offered but each command fails ✓ | refuses ✓ | files |
| Docker, with the options below | files, shell ✓ | files, shell ✓ | files |

✓ tried with the real binary and a fake model, on Ubuntu 24.04 (kernel 6.8) and
Docker 29. For Claude that was only whether a command runs; for Codex,
`packages/agent-codex/tests/guarded.test.ts` tries to break each guarantee.
◇ from the documentation and source of Claude Code and Codex 0.179; not tried.
Unmarked: Pi's checks are in our own code and tested without a real host.

What a host needs:

- **macOS**: nothing. Both use Seatbelt, which is part of the system.
- **Linux**: `bubblewrap`, and for Claude also `socat`. Codex ships a
  `bubblewrap` of its own as a fallback.
- **Ubuntu 24.04 and later** forbid user namespaces to programs without an
  AppArmor profile. Install `bubblewrap`, write this to
  `/etc/apparmor.d/bwrap` and run
  `sudo apparmor_parser -r /etc/apparmor.d/bwrap`:

  ```text
  abi <abi/4.0>,
  include <tunables/global>

  profile bwrap /usr/bin/bwrap flags=(unconfined) {
    userns,
  }
  ```

  Ubuntu's own `bwrap-userns-restrict` profile is enough for Codex, but every
  command of Claude's fails with it.
- **Docker**: `bubblewrap` and `socat` in the image, the profile above on an
  Ubuntu host, and all three of these options (or `--privileged`, which is
  worse). They weaken the container's own isolation from its host.

  ```sh
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined
  ```

How Codex is confined (`packages/agent-codex/src/guarded.ts`): a permission
profile in the run's private `config.toml`, which its shell, patches, image
reader and subagents all go through.

- On Linux it lists what may be read: the system folders and every top-level
  folder that holds nothing private. On macOS it allows reading and denies the
  private paths.
- It is also named on the command line. A resumed thread otherwise keeps the
  permissions it was saved with.
- Before the model is asked, a probe in the same sandbox has to show that it
  starts and hides `CODEX_HOME`. If it doesn't, the run fails with the reason and
  the chain falls back to the agent's next runtime.
- `.git`, `.codex`, `.agents` and `.aws` directly in the working directory are
  read-only, so `git init` fails there. Repositories in folders below it work.
- On Windows its sandboxes either can't deny reads, can't block loopback, or need
  an administrator to set them up.
