# ApexBuild architecture

ApexBuild is the thin successor of ApexAgent. This document is the contract
between everyone working on it. If the code has to differ from it, change this
document in the same commit and say so.

ApexAgent (the `apexagent` repository) is the reference for behavior and UI.
It is read-only: copy from it, never edit it.

## 1. Goals

1. A desktop app that works with no server and no internet connection of its
   own. API, database, worker and MCP server ship inside it. The user's phone and
   other computers can use it too, when the user allows it (§5.9).
2. The same code also runs online as one server, used from a browser or from
   the desktop app, or from the mobile app, which is only a client.
3. Deploying the online version is one container and one volume, with the
   socket of Docker or Podman. There is no separate worker, database or MCP
   service to set up, and no required environment variable.
4. The UI looks and behaves exactly like ApexAgent's: same layout, styles,
   components and texts. Only removed features disappear, the product name
   becomes ApexBuild, and sessions and tasks are on the account's pages (§11).

Where agents run, now and later, is in [runtimes.md](runtimes.md): Docker or
Podman containers by default, with a sandbox or a GPU as a switch in the app.
Workers' settings, images and session files are there too.

"No internet" is about the app itself. An agent still calls its model
provider, and git still calls its remote.

Models are outside ApexBuild: it never downloads, starts or manages one. Agent
settings may later take the address of a model server the user runs. That is
not planned work now.

## 2. One process

```text
apps/desktop (Electron) ──starts──▶ apps/server ◀── browser
        │                             │  Hono HTTP API, SSE
        └── window on the server URL  │  SQLite file
                                      │  static files of apps/web
                                      │  MCP endpoint at /mcp
                                      │  worker loop (in process)
                                      └──▶ runner: one per run, in a container
                                           or as a child process
```

The runner is a process of its own that talks to `/api/runner/*` over HTTP with
its run token, as in ApexAgent. Where it runs is a setting of the worker: in a
container made by Docker or Podman, the default online, or as a child process, the
default in the desktop app ([runtimes.md](runtimes.md)). A container has no way
to the server but through its worker (runtimes.md §3). The worker loop runs inside the server process
and uses `/api/worker/*` over loopback with a token generated at each start.
The online version can have more workers on other machines, which use the same
protocol with a token of their own (§5.6).

| Mode (`APEX_MODE`) | Used by | Listens on | Sign-in |
| --- | --- | --- | --- |
| `local` | the desktop app | `127.0.0.1`, and for other devices the networks the user chose (§5.9) | automatic, one owner account; other devices are paired |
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
| `packages/provider`, `provider-local`, `provider-container`, `provider-boxlite` | `@apex/provider…` | Sandbox contract and its providers ([runtimes.md](runtimes.md)) |
| `packages/worker` | `@apex/worker` | Worker loop, as a library |
| `packages/mcp` | `@apex/mcp` | MCP server: HTTP handler and stdio command |
| `apps/server` | `@apex/server` | API, database, everything in one process |
| `apps/web` | `@apex/web` | Vite + React single-page app |
| `apps/desktop` | `@apex/desktop` | Electron app |
| `apps/android` | – | Android app, a client of a server (§7.1). Kotlin and Gradle, not part of the npm workspaces |

At the root, `npm run build` builds the runner, the web app and the server, in
that order (not the desktop app); `npm run dev` runs the server and the web app
together; `npm run dev:desktop` builds, then starts the desktop app.

## 4. Removed features

Not ported, with their tables, routes, screens, tools, texts and tests:

- Deployments: `deploys`, deploy gateway, tickets, branch deploys, deployed MCP
  servers, `.apex/deploy.yaml`.
- Artifacts: `builds`, `build_artifacts`, public build links, `.apex/build.yaml`.
- Executor (executor.sh). **Connectors and environment variables stay.**
- Sandbox images made from recipes, session disks, and the Railway and Firecracker
  providers. OCI images, session volumes, Docker, Podman and BoxLite replace them
  ([runtimes.md](runtimes.md)).
- Worker extras: the Worker metrics page, priority, drain from the UI,
  dismissals, metrics history. Several workers and a small Workers page stay
  (§5.6).
- The per-agent "sandbox" choice and run routing by sandbox. Whether runs get one
  is a setting of the worker. What a run may still wait for is in §5.6.
- S3 file storage. Files are stored in the data directory.
- Data backfills from older ApexAgent versions.

Protocol modules that go: `deploy-gateway`, `deploys`, `deploy-mcp`,
`executor`, `builds`, `images` (`workspace-image` is new), and `configs`, which only read their YAML
files. `RepositoryBranchesResponse` goes too: only the deploy and build dialogs
listed branches. `workers` keeps `RuntimeAvailability` and gets the types of the
Workers page (§5.6). At the end of a run the runner says whether its working
directory can go (`RunWorkspaceState`, runtimes.md §5). All other modules keep their type and field names,
minus fields that only served a removed feature.

The MCP tools `list_workers` and `dismiss_worker` go with the Workers page. The
standalone MCP HTTP service goes too: the server mounts the handler at `/mcp`,
and at `/.well-known/oauth-protected-resource` for the OAuth metadata.

Everything else stays: sessions and chat, subagents, tasks, agents, inbox,
workflows, knowledge, director, repositories, git access, GitHub App, pull
requests and merge queue, connectors, environment variables, model secrets and
usage, organizations and members, API keys, MCP and its OAuth sign-in, notifications.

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
| `APEX_RUNNER_ENTRY` | `../runner/index.js` next to the bundle, or this checkout's runner | The runner's entry script, run with `process.execPath` |
| `APEX_IMAGE` | found by itself | ApexBuild's own image for the container runtime, for a machine that can't get the public one ([runtimes.md](runtimes.md) §3) |
| `APEX_SECRETS_KEY` | generated | 32 bytes in base64; overrides `secrets.key` |
| `APEX_BUILD`, `APEX_BUILT_AT` | set by a published image | Which build this is, for updates (§5.10). Nobody else sets them |

How the built-in worker runs agents, and how many at once, isn't in the
environment: those are settings in the app ([runtimes.md](runtimes.md) §2),
`enabled` among them. The worker starts with the server whenever a runner is
found; without one the server says so and serves without it.

The server's (or external worker's) environment also reaches the agent runtimes, through the allowlist
in `packages/provider-local/src/env.ts`: model credentials, proxy settings, and
`APEX_CLAUDE_PATH`, `APEX_CODEX_PATH` and `PI_PACKAGE_DIR` (§7).

An external worker (`node index.js worker`, §5.6) is another process with its
own variables, and reads none of the server's above except
`APEX_RUNNER_ENTRY` and `APEX_IMAGE`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `APEX_SERVER_URL` | required | The server's URL |
| `APEX_WORKER_TOKEN` | required | The token shown when the worker was added |

Data directory: `apex.db`, `secrets.key` (generated on first start, mode
0600), `files/`, `sandboxes/` (runs of the `local` runtime and the clones images
are built from; with containers, session files are in the engine's volumes), `before-update/`
(copies of the database, §5.10), and `apex.lock` while a server runs: a second
server on the same directory refuses to start. A run's temp directory is in the
system's temp folder instead, because Claude Code's sandbox needs a short path.

### 5.2 Start and stop

When it is ready the server prints one line to stdout:

```text
APEX_READY {"url":"http://127.0.0.1:47800"}
```

If it was started with an IPC channel it also sends
`{ "type": "ready", "url": "…" }`. It stops cleanly on SIGINT, on SIGTERM and
on the IPC message `{ "type": "shutdown" }`: it ends its runs, closes the
database and exits 0. It does the same when the IPC channel closes, so it
never outlives the process that started it. A failed
start prints the reason to stderr and exits 1.

A run of the built-in worker that was working then fails. Its chat, the panel
beside it and the inbox give the same reason: "This run stopped because
ApexBuild was closed." in `local` mode, "… because the server was restarted."
in `server` mode, and "… ended unexpectedly." when the server didn't stop
cleanly. A runner that dies by itself reads as "The runner stopped
unexpectedly: …".

### 5.3 Local mode

- The first start creates the owner account (a server admin). There are no
  passwords: signing in with one, setting one and a provider's sign-in are refused.
  Another device is paired with a code instead (§5.9).
  There is never a second one: registration and invites are refused, because
  an API key could otherwise make an account with a browser session (§10.1).
- `GET /api/auth/local?token=<APEX_LAUNCH_TOKEN>` sets the session cookie and
  redirects to `/`, or to the setup (below) until that is done. A wrong or
  missing token is a 403. Without `APEX_LAUNCH_TOKEN` the route is a 404.
- On `127.0.0.1`, requests whose `Host` isn't `127.0.0.1:<port>` or
  `localhost:<port>` are refused, against DNS rebinding; `tailscale serve` is the
  exception (§5.9). ApexAgent's cross-site check stays, in both modes.

**The setup** (`/onboarding`, both modes) asks for model secrets and git access:
a token, or GitHub through the server's GitHub App, which a server admin can
create from there. In the desktop app it first asks where agents run, in containers
or directly on the computer, and saves that as the built-in worker's `runtime`
(runtimes.md §2). Nothing in it is required, and all of it is in Settings too.
Every way to sign in leads there (`homePath` in `lib/auth/types.ts`) until the
user leaves it with "Continue to dashboard", which sets `users.setup_done_at`. A
sign-in that was asked for by a page (`next`) returns to that page.

**Plan limits.** The usage icons, `list_agents` and the MCP tool
`get_usage_limits` show the limits of the credentials a run could use
(`apps/server/src/server/model-usage-store.ts`). For each provider those are the
account's model secrets, each with limits of its own (§5.8); an icon shows their
average and lists them when it is opened. In `local` mode without one it is the
computer's own sign-in. In `server` mode the machine's sign-ins are never read or shown.

The server doesn't read the computer's sign-ins itself. It starts the runner's
entry as `model-usage <provider>` (`packages/runner/src/computer-usage.ts`), one
short-lived process per provider, in an empty directory and with the environment
a run gets, so it finds what a run finds, also in the packaged app. The process
answers over its IPC channel with the finished `ProviderUsage`; its output is
discarded, because nothing masks it. After 30 seconds it is killed with
everything it started, and it ends with the server.

| | In this order | How the limits are read |
| --- | --- | --- |
| Claude | `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` (billed per token), `CLAUDE_CODE_OAUTH_TOKEN`, Claude Code's sign-in | Claude Code is asked, in a session that never gets a message: only it can read the keychain and refresh its token. The SDK calls this API experimental, so an unknown answer reads as "unavailable" |
| Codex | `OPENAI_API_KEY` or `CODEX_API_KEY` (billed per token), `CODEX_AUTH_JSON`, `~/.codex/auth.json` | With its access token, which is never refreshed here. An expired one is renewed by the next run or `codex` |
| OpenCode Go | Pi's login, `OPENCODE_API_KEY` | With the key Pi's SDK resolves |

Vercel Token Pass is only ever a model secret, and its icon only shows with one. Its
month and 5-hour window are in `token_pass` of the AI Gateway's `GET /credits`, which
Vercel's docs don't mention.

Claude Code asks for no limits while `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
is set, as it is for runs, and answers as if there were none. So this session
turns off telemetry, error reports, updates and feature flags one by one instead.
When it can't read them it repeats the ones it read within the last hour, without
saying so; signed out, it doesn't.

Answers are kept per credential for 2 minutes (5 when reading them cost a request
to a model, 1 after an error). The sidebar's request returns after a second with the providers
that are ready and asks again for the rest: a browser has six connections to a
server, and a slow read mustn't hold them. A sign-in on the computer shows up when that ends, or at once
with the refresh button.

**Codex's refreshed sign-in.** A run works on a copy of `~/.codex/auth.json`, and
when Codex refreshes that, the old refresh token is used up. So the runner puts
the new sign-in back, in one step, if the file still holds what the run started
with. Otherwise somebody else has a newer one, which stays.

Cookies are `Secure` with the `__Host-` prefix only when `APEX_PUBLIC_URL` is
https.

### 5.4 HTTP API

Paths, bodies and responses are ApexAgent's, except those of sessions and tasks
(§11.4) and of model secrets (§5.8). Route handlers keep the Web
standard signature `(request, { params: Promise<…> }) => Response` and are
mounted on Hono, so they can be ported almost unchanged. `next/headers` is
replaced by a request context in `AsyncLocalStorage`.

ApexAgent's pages loaded some data on the server. The web app gets it from
these instead (new routes marked *new*):

| Request | Response |
| --- | --- |
| `GET /api/auth/me` | as before; 401 when signed out |
| `GET /api/auth/options?next=<path>` *new* | `{ mode, canRegister, providers }`: what `AuthScreen` takes. For another device of a desktop app also `pairing: true` (§5.9). Public. |
| `POST /api/auth/pair` *new* | `{ code }` → `{ user }` and the session cookie: pairs a device (§5.9). Public; a 404 in `server` mode, like the next four. |
| `GET`, `PATCH /api/remote-access` *new* | `RemoteAccess`: the settings, this computer's addresses, whether a code is waiting, and the paired devices. `PATCH` takes a part of `RemoteAccessSettings`. Only the computer's own browser session, like the next three. |
| `POST /api/remote-access/pairing` *new* | 201 `{ code, expiresAt }`; 409 while other devices may not connect |
| `DELETE /api/remote-access/pairing` *new* | 204: the code no longer counts |
| `DELETE /api/remote-access/devices/:id` *new* | 204: the device is signed out at once |
| `POST /api/account/setup` *new* | 204: the user is done with the setup (§5.3), so signing in leads to `/` |
| `POST /api/github-app` | as before, and `returnTo`: `/onboarding` or, by default, the App's settings, where GitHub's answer leads |
| `GET /api/overview` | as before; `recentSessions` has the director's sessions too, whose `workspace` is null. `workers`: who sees which is in §5.6 |
| `GET /api/knowledge` | as before |
| `GET /api/knowledge/:slug` *new* | `{ article }`: a built-in article, as `knowledge/[slug]/page.tsx` loads it; 404 otherwise |
| `GET /api/registration/invites/preview?token=` *new* | `{ preview }`, or `{ preview: null }` for a dead link. Public. |
| `GET /api/oauth/authorize?<query>` *new* | `{ appName, params, target }`, or 400 `{ error }`. Public. |
| `GET /api/workspaces/:workspace/access` *new* | `{ workspaceId, role }`; 404 when unknown or not a member |
| `PATCH /api/registration` *new* | `{ registrationOpen }` in and out: opens or closes registration. Server admins only. |

| `GET /api/workers` *new* | `{ workers, organizations, serverUrl }`. Server admins only, like the rest of `/api/workers`. In `local` mode the built-in worker alone, and no organizations. |
| `PATCH /api/workers/:id/settings` *new* | `WorkerSettingsPatch` → the worker. Signed in only, no API key. Works in `local` mode; the routes below are a 404 there. |
| `POST /api/workers` *new* | `{ name, organizationId? }` → 201 `{ worker, token }`. Signed in only, no API key. |
| `POST /api/workers/:id/organization` | `{ organizationId }`, null for a public worker → the worker |
| `DELETE /api/workers/:id` *new* | `{ failed, requeued }` |
| `GET /api/workspaces/:workspace/image` *new* | `WorkspaceImage`: what the workspace's runs start from, and where each worker is with it (runtimes.md §4). Members. |
| `PUT /api/workspaces/:workspace/image` *new* | `ImageSource` → `WorkspaceImage`. Workspace admins, like the next. |
| `POST /api/workspaces/:workspace/image/rebuild` *new* | → `WorkspaceImage`; 409 for the default image |
| `PUT /api/workspaces/:workspace/image/schedule` *new* | `{ schedule }`, a `RebuildSchedule` or null → `WorkspaceImage`; 409 for the default image. Workspace admins. Starts nothing by itself. |
| `GET /api/workspaces/:workspace/image/log?worker=<id>` *new* | `{ log }`: the end of its latest pull or build on that worker. Members. |

`DELETE` of a repository answers 409 while the workspace's image is built from it.

Gone with their features: the routes of builds, deploys, sandbox images and
executor, and ApexAgent's worker routes that aren't in the table. ApexAgent's
addresses of a session, a run, a file or a task under a workspace, and those
under `/api/director/sessions`, are gone too (§11.4).

Someone who isn't in a workspace gets the same 404 for it as for one that
doesn't exist, on every route and in every tool.

A repository's URL is `https://`. `http://` is accepted too when
`APEX_GIT_ALLOWED_PROTOCOLS`, which the runners' git follows, lists `http`.

The MCP endpoint's OAuth resource is `<origin>/mcp`, where the origin is
`APEX_PUBLIC_URL` or else the request's own.

The server keeps an idle connection open for 3 minutes. A request sent just as
a server closes its connection is lost, so the client or the reverse proxy has
to close first: a proxy's idle time towards the server must be shorter.

An unknown `/api/*` path is a JSON 404. Any other GET without a matching file
returns `index.html`, except under `/assets/`, where it is a 404.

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
- Raw `sql` in a select isn't decoded: a computed boolean or date needs
  `.mapWith(Boolean)` or `.mapWith(column)`.
- A platform tool's handler runs inside one write transaction. One that opens
  its own transactions is marked `ownTransactions` in the registry.
- Knowledge search uses FTS5.
- One script, `apps/server/database/schema.sql`, creates a new
  database. `npm run db:generate -w apps/server` writes it from
  `schema.ts`, `database/search.sql`, the full-text index and its triggers,
  which drizzle-kit can't describe, and `database/installation.sql`, the random
  id of this installation. A test fails when it is out of date.
- **A change to the schema needs a migration too**, because people have data in
  ApexBuild: `database/migrations/<number>_<name>.sql`, plain SQL, numbered without a
  gap. `0001_baseline.sql` is the schema they start from. A test applies them all and
  fails when that doesn't lead to the schema of `schema.sql`. Never edit or renumber one
  that is on `main`; when two branches took the same number, the later one changes its own.
  One that converts data needs a test with rows in it.
- To change what `ALTER TABLE` can't, a migration makes the table anew: create it
  under another name, copy the rows, drop the old one, rename. Foreign keys are off
  meanwhile, so dropping it deletes nothing else, and checked before the end. Indexes and
  triggers go with the old table and have to be created again.
- `user_version` is the number of the last migration a database has. At startup a new
  one is created, an older one gets what it lacks, each in one transaction: all of it or
  nothing. A database of a newer version, or of a development version from before
  the baseline, is left as it is: the server doesn't start and says why and what to do, on
  stderr and on the desktop app's error page. Nothing is ever deleted automatically.

### 5.6 Workers

A worker never opens the database. It asks the server for work over HTTP
(`/api/worker/*`), so there can be any number of them, on any machine, and
SQLite is enough: a claim is one write transaction in the one server process,
so two workers can't get the same run. The queue is the `runs` table. Queueing
a run and updating its session commit together, which a separate broker such as
RabbitMQ couldn't do, and it would be one more service to deploy.

| | Built-in worker | External worker |
| --- | --- | --- |
| Where | in the server process | its own process or container, `server` mode only |
| Token | generated at each start, never stored | created by a server admin, one per worker, stored as a hash, revocable |
| When the server restarts | its runs end with it and are settled | its runs go on and reconnect |

An external worker is the same image with another command
(`node index.js worker`, or `node apps/server/dist/index.js worker` in a
checkout). It needs two variables and, in a container, the engine's socket:

```sh
docker run -d --name apexbuild-worker --restart unless-stopped --stop-timeout 60 \
  -e APEX_SERVER_URL=https://apex.example.com \
  -e APEX_WORKER_TOKEN=apexw_… \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/daethalus/apexbuild worker
```

- What it runs agents in, how many at once and whether it takes runs at all are
  its settings in the app. It gets them with its heartbeats and follows a change
  without a restart ([runtimes.md](runtimes.md) §2).
- It opens no database and needs no data directory or volume. Runs of the
  `local` runtime, and the clones images are built from, are in
  `apexbuild-worker-<uid>` in the system's temp folder (`TMPDIR`).
- It waits for a server that can't be reached, at the start and later. It ends
  with code 1 and says why when a setting is wrong or its token is refused.
- On SIGTERM it takes no new runs and gives the current ones
  25 seconds to end; runs still going then fail with a message. A
  second signal stops it at once. The container's stop timeout must be longer
  than the drain: Docker's default is 10 seconds.
- The token names the worker, so there is no id to configure. A second process
  with the same token takes over from the first, which ends its runs and exits
  with code 0, so that a restart policy for failures doesn't take the worker
  back. A process that is already draining keeps its runs until they end, so a
  rolling update works. Two processes that are always restarted need two tokens.
- A server restart, clean or after a crash, settles only the built-in worker's
  runs. Leases are extended by the time the server was away, so the runs of
  external workers go on; they keep their events and send them again for up to
  5 minutes.
- A worker that goes silent loses its lease after 30 seconds. Runs that had not
  started go back in the queue; started ones fail with a message, as in
  ApexAgent.
- A worker receives the prompts, model secrets and git tokens of the runs it
  takes. A public one can take any run in the queue, one given to an
  organization only that organization's (§5.7), so it must be a machine the
  organizations it works for trust. Use an `https` URL. It can only report on
  attempts it was handed: heartbeats, exits and issues about any other run
  change nothing, and the runner routes want the token of that one run.
- To keep the engine's socket away from the server, turn the built-in worker off
  in its settings and add an external one.

Server settings → Workers lists the workers (name, organization, online or not,
slots in use, last seen), changes their settings (runtimes.md §2), adds one, for
an organization or public (§5.7), showing the command above with its token once,
and removes one. In `local` mode there is the built-in worker with its settings
alone, and an external worker's token is refused.

The overview shows the workers to everybody: a server admin sees all of them,
others the public ones and their organizations'. Each has its state, its slots, how busy its
machine is and, in a dialog that a click on it opens, the sessions it runs. Of a session the
caller may not open it says only that there is one, also to an admin. The settings page keeps the rest: limits, images
and what is installed on the machine.

**Heartbeats.** A worker reports every 5 seconds: the sandboxes it holds, and as
far as it has them its capabilities, its status, its machine's CPU, memory, disk and
GPU use (the last report only, there is no history), its images and, at most once a
minute, the session files and copies of repositories it keeps. A malformed optional part is dropped, never
the heartbeat, which keeps the lease. The answer names the sandboxes to destroy,
this installation and the worker, the worker's settings, the images it should
have and, after a report of what it keeps, what to pack or delete. What didn't
change isn't written again.

**Who gets a run.** A claim takes the oldest runs that this worker may have:

- it is turned on, and its last status is `ready` for its settings. A status from
  before the last change to how runs are made doesn't count. A worker that never
  sent a status counts as ready;
- it takes that workspace's work (§5.7);
- the run's workspace uses the default image, or this process of the worker has
  reported an image of the workspace ready; the run gets the newest such one. A
  director's run always has the default image.

Of several workers that wait, the one with the highest `priority` in its settings
goes first (−100 to 100, 0 unless changed; equal ones share the work): a claim
leaves alone what a waiting worker with a higher number could take, by the same
conditions. Waiting means a claim that is open now, with free slots. So the next
worker gets the run at once when the first is full, turned off or has stopped
asking, and within 30 seconds when its machine vanished. Model checks go the same way.
The open claims are in memory (`worker-claims.ts`): right after the server's own
restart, whoever is back first takes what is queued. A run that has started
stays where it is. A session whose worker is full or off goes on with another, which
clones its repositories again.

**A manager's choice.** `list_workers` tells a manager which workers take its
workspace's work (`workspace-workers.ts`): for each whether it can start a run now and
why not, its priority, sessions and free slots, whether agents there get the GPU, the
machine's memory and CPU use and the limits per session. That is more than the overview
says, to every member: the GPU's name and the limits, which an agent there could see
itself. `spawn_subagents` takes one of them as a subagent's `worker`
(`subagents.worker`). Then no other takes its runs, whatever the priorities; a retry
stays there unless the manager names another, or `any`. A choice that can't work
(unknown, offline, turned off, a problem, no containers for the workspace's image) is
refused, so the manager can make another. One that is full, or getting ready, is taken,
and the answer says that the subagent waits. When the worker goes away later the
subagent waits too, and its session says for what; when it is removed, the subagent
fails, which wakes its manager.

A claimed run has 2 minutes until its runner starts. While heartbeats list it as
`creating` that is extended, up to 15 minutes after the claim: unpacking session
files or a large image takes that long. While nobody may claim a run, its session
says why, with the worker's or the build's own message (`queue-notice.ts`).

| API, server admins only | |
| --- | --- |
| `GET /api/workers` | `{ workers }`, the built-in one (`local`) included |
| `PATCH /api/workers/:id/settings` | `WorkerSettingsPatch` → the worker, which gets them with its next heartbeat. Needs a browser session: an agent with an API key could turn its own sandbox off |
| `POST /api/workers` | `{ name, organizationId? }` → `{ worker, token }`. The only time the token is shown. Needs a browser session: an API key can't create one |
| `POST /api/workers/:id/organization` | `{ organizationId }`, null for public → the worker |
| `DELETE /api/workers/:id` | Revokes the token at once. The worker's runs are handled as if it had gone silent; a subagent that was to run only there fails |

A name is the worker's id: up to 64 letters, digits, `.`, `_` and `-`, starting
with a letter or digit, and not `local`.

What SQLite can't do is several server processes on one database. The server
locks its data directory and refuses to start when another one uses it. The
lock is the operating system's, so a crash frees it; it needs a local disk, not
a network file system. If one server is ever not enough, that is the point to
add Postgres; nothing else needs it.

The data directory's disk matters more than the CPU. SQLite waits for the disk
(`fsync`) in the server's one thread, about once per 4 MB written, and nobody is
answered meanwhile: unnoticeable on an ordinary SSD, seconds on a disk whose
`fsync` takes seconds. `apps/server/scripts/load-test/index.ts` measures it:
with 40 runs on 5 workers, each writing 20 pieces of text a second, watched by
5 browsers, and the data in memory, the server used about 85 % of a core and
text reached the browser in 60 ms (p50) and 130 ms (p95).

**What runs used.** Each run keeps its own statistics (`RunStats`: tokens by kind,
cost, context, compactions), start and end in `runs`, from its runner's
`agent-updated` events. A session's snapshot lists its runs and
each subagent's (`SessionRun`), the page follows them with the session's events, and
the totals of the panel are sums of that list, made where they are shown.

A runtime reports what its run alone used. Claude Code, Codex and Pi all go on
counting from the saved session's total when they resume one, so each runtime takes
off what the transcript says was used before. A stopped run counts too: Claude Code
saves what it used in the transcript, which is read once it has ended, and Codex in
the thread's file (its rollout).

The numbers change after every model response. Claude Code and Codex only report a
run's totals at its end, so until then the Claude runtime adds up the usage of the
streamed responses (without the cost, and without what its own subagents use), and
the Codex runtime reads the lines Codex adds to the rollout.

The **context** is what the model held after its last response: everything that
response was sent and wrote. It isn't a sum, so the panel shows the newest run's, which
the next run goes on from. A runtime that summarizes the conversation to make room
(a compaction) reports that, and the smaller context.

### 5.7 Organizations

As in ApexAgent: an organization owns workspaces, people and workers.

- Every account gets an organization of its own, which can't be deleted. An
  account can be in several. Someone who administers none gets a new one when
  they need it. An invite link joins no organization: an admin adds the person
  once they have an account.
- Every workspace is in exactly one organization
  (`workspaces.organization_id`). The organization's admins administer all its
  workspaces, its members work in all of them. There are no rules per
  workspace.
- `workspace_members` says who can open what, and is derived: only
  `syncWorkspaceAccess` writes it, in the transaction that changes members or
  moves a workspace. Write transactions are serialized, so rules such as "the
  last admin stays" need no locks.
- Someone who loses a workspace loses it at once: open event streams check
  again (`access:<user>` signal) and end with `event: gone`. Their director
  sessions stay, without that workspace as anchor.
- Moving a workspace takes an admin of both organizations.
- Its admins can delete a workspace (Workspace → General), the last one too. It
  goes with everything in it, everyone's (`workspace-deletion.ts`): workers are
  told to stop its runs, open event streams end with `event: gone`, stored files
  are removed and its connectors' sign-ins revoked. What is at the git host stays.
  Director sessions anchored there stay too, without an anchor. Nothing brings a
  workspace back, so the page asks for its name first; the API doesn't.

| Request | Response |
| --- | --- |
| `GET`, `POST /api/organizations` | the caller's organizations; create one |
| `GET`, `PATCH`, `DELETE /api/organizations/:id` | one with its people, workspaces and workers; rename; delete an empty one |
| `GET /api/organizations/:id/users?query=` | accounts to add, for its admins |
| `POST /api/organizations/:id/members`, `PATCH`, `DELETE …/members/:userId` | add, change the role, remove or leave |
| `DELETE /api/workspaces/:workspace` | 204: deletes the workspace for good. Its admins only |
| `GET /api/workspaces/:workspace/workers` | the workers it can choose from. Its admins only |
| `PATCH /api/workspaces/:workspace` | `{ workers }`, among its other settings: the names of the chosen ones, null for any |

They replace `POST /api/workspaces/:workspace/members`, its `/members/:userId`
and its `/users`; `GET /api/workspaces/:workspace/members` stays.

An external worker may belong to an organization
(`external_workers.organization_id`), which a server admin chooses. The server
then hands it only that organization's work, by the conditions in
`worker-organizations.ts`:

- runs and model checks of its workspaces, and model checks its members ask
  for in their account settings;
- a director's run only when its user can open no workspace of another
  organization. The run would hand the worker the others' data. ApexAgent
  allows it.

A worker without an organization is public and takes everybody's work. The
built-in worker always is; its settings can turn it off. A change
applies to the next claim, and wakes the waiting ones; what a worker already
runs goes on. An organization with workers can't be deleted. A run that waits
while only others' workers are online says so.

A workspace's admins can choose among the workers that are there for it (Workspace →
General, `workspaces.workers`). Then only those take its runs and model checks and
make its image, whatever their priority, and work waits when none of them is
available; the session says for which. A chosen worker that is removed, or given to
another organization, stays chosen until somebody changes it: otherwise the others
would take the work unasked. A director's run belongs to no single workspace, so
what one chose doesn't count for it.

In `local` mode the owner's organization exists, and the web app shows no sign
of it: no Organizations settings, no Members page, no choice of organization.

### 5.8 Model secrets

ApexAgent keeps one value per account and variable. Here an account can have
several secrets for the same provider (two Claude subscriptions, say), each a
row of its own with a name. Adding one never changes another.

| | |
| --- | --- |
| `GET /api/account/model-secrets` | `{ secrets, strategy, developmentKey }`, never a value |
| `POST /api/account/model-secrets` | `{ name, value, label?, endpoint? }` adds one; `name` is the variable |
| `PATCH /api/account/model-secrets` | `{ strategy }` |
| `PATCH`, `DELETE /api/account/model-secrets/:id` | `{ value?, label?, endpoint? }` changes one, or removes it |

Agents know nothing of this: they choose a provider's model, and the pickers
list each provider once. A run's secret is chosen when its runner fetches it
(`apps/server/src/server/model-secret-choice.ts`), among those the runtime can
sign in with (only Claude Code takes a Claude Code token, only Codex a ChatGPT
sign-in):

1. plans with room, by the usage of the windows that limit the run's model;
2. plans whose usage can't be read;
3. keys that bill per token, because they cost extra;
4. used-up plans, the one that resets first in front.

Among equals the account's strategy decides. `in-order` takes the first in the
list, so a plan is used until nothing is left. `round-robin`, the default, takes
the least used plan. A run in progress counts as 5% more, because its usage shows
up only later, so ten runs started at once are shared out. The secret a session
already uses counts as 15% less, because another account has none of its prompt
cached. Equal ones take turns.

The choice needs the plans' usage, which may have to be read first. A run waits
for that at most 3 seconds, then takes what was last known, and it doesn't wait
at all when there is nothing to choose.

What is known can be minutes old, so the runner gets all the candidates in order.
When a runtime fails before it wrote any of the reply, the runner tries it with
the next secret, and only then the agent's next model (§5.11). A plan that runs out in
the middle of a reply still ends the run; trying again chooses anew.

Two things follow a secret by its id. A ChatGPT sign-in Codex refreshed goes back
to the secret it came from. And a transcript of an OpenAI model is continued only
with the secret that wrote it, because OpenAI encrypts the reasoning in it for
that account and refuses another's; with another secret the session goes on from
its text.

**OpenAI-compatible APIs.** Many services speak OpenAI's inference API at a URL of
their own: OpenRouter, Groq, vLLM, Ollama, a company's gateway. A secret named
`OPENAI_COMPATIBLE_API_KEY` is for one of them and has an
`endpoint: { baseUrl, api }` (`packages/protocol/src/model-endpoints.ts`). Its key may
be empty, for a service that wants none.

| `api` | Runtimes |
| --- | --- |
| `responses` | Codex and Pi. The service must have `/responses`; Codex speaks nothing else |
| `chat-completions` | Pi |

- **Each base URL is a provider of its own.** It is `RuntimeModel.provider`, and a
  model's id is `<base URL>#<the service's id>`, so the same model at two services
  stays apart. Keys for the same URL share its runs as described above.
- **The runner reads the models**, from `GET <base URL>/models`, because only it is
  where the agents run: `localhost` is the sandbox there, or the computer in local
  mode without one. The model check after a change reads them, and every run does
  again. The server never calls the URL. It keeps the list, or why it couldn't be
  read, with the secret (`endpoint_catalog`), and Settings shows it. A read that
  fails keeps the last list. A service without `/models` offers nothing.
- **A worker behind the server's build may not know of them.** While a worker with
  the server's build waits for work, it gets the model checks, whatever the priorities
  (`claimantsBefore`). A check whose report leaves the endpoints out says so in
  Settings. Endpoints without models are read again by the next automatic check.
- **A run reports as the build it began with**, also after an update. Each report says how
  much its runner makes of a list (`ENDPOINT_READER`): an older one doesn't replace a newer
  one's list, and a list from an older one is read again.
- **Only the owner's catalog has them** (`getRuntimes(userId)`), unlike the models the
  runtimes report, which are the same for everybody.
- **A new base URL needs the key again.** Otherwise somebody at an unlocked browser
  could have a stored key sent to an address of their own.
- The URL and the key come to the runtime with the run's request
  (`AgentRequest.endpoint`), not in the runner's environment.
- A list says little about a model, so these have no cost, and Pi sends them text only.
- **A choice of effort only where the list has one**, as the AI Gateway's
  `reasoning_options` does (`EndpointModel.efforts`). Many services refuse a parameter
  they don't know, so nothing is asked for unless a level was chosen: the default is
  the model's own.
- **A model can be on one API only.** Command Code says so in `supported_endpoints`,
  whose answer is kept as `EndpointModel.apis`. Pi then uses the API the model is on,
  Codex isn't offered what isn't on Responses, and a model on neither is left out.

**Known services.** Command Code and Vercel Token Pass are such services too, but
providers of their own in Settings, where a user only enters a key. `MODEL_SERVICES`
(`packages/protocol/src/model-endpoints.ts`) has what ApexBuild knows about them. All
of the above holds for them, except that the provider's id takes the place of the base
URL: `RuntimeModel.provider` is `command-code`, and a model's id is
`command-code#<the service's id>`. The address isn't stored, so it can change without
touching anybody's agents.

| Service | Peculiarity |
| --- | --- |
| Command Code | Refuses requests on a plan without the conversation's id in `CommandCode-Session-Id`, so the runner adds the session's (`AgentRequest.endpoint.headers`), also for a user's own secret with this URL. Claude models are only on Anthropic's API there, so they aren't offered |
| Vercel Token Pass | A Token Pass key is listed just the pass's models, so those are offered as they come and follow Vercel's changes. The runner tells such a key by a list less than half of what anybody gets (`EndpointReport.planOnly`). To a standard key the AI Gateway lists hundreds and not which ones the pass covers: of those only the ones in `models` are kept, the list from Vercel's docs, because the others bill credits |

To add another one: an entry in `MODEL_SERVICES`, a provider with the same id in
`MODEL_PROVIDERS`, and its secret in `model-usage-store.ts`.

### 5.9 Other devices

The desktop app's server can also be used from the user's phone or another
computer: in a browser, in the Android app, in the desktop app there, and by MCP
clients. Settings → This computer → Other devices turns it on
(`server_settings.remote_access`); it is off by default. The computer has to be on,
with ApexBuild running. How the devices reach it is the user's own network's
matter: ApexBuild runs no relay and opens no port in a router.

**Where it answers** (`apps/server/src/server/remote-access.ts`). The server of the
app itself stays on `127.0.0.1`. Each address of a chosen network gets a listener of
its own on the same port, so every request says by the way it came whether it is
another device's. Every 10 seconds, and when the settings are read, the listeners
follow the computer into other networks.

| Network | Default | Addresses |
| --- | --- | --- |
| Tailscale | on | `100.64.0.0/10`, not on a modem, whose phone company may use that range too |
| Local network | off | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, not on the networks of containers and virtual machines in this computer |

It never answers on a public address, on `0.0.0.0` or on IPv6. "Local network" means
every private network the computer joins, a café's too. A virtual network the app
doesn't know by its interface's name counts as one.

`tailscale serve` on the computer works as well, for https with a certificate: it
passes on to `127.0.0.1` and keeps the `Host`. `<name>.<tailnet>.ts.net` is
accepted there while Tailscale is on. A request that says it was forwarded
(`X-Forwarded-For`, `X-Forwarded-Host`) is another device's whatever name it asks for.

**Pairing** (`devices.ts`). "Pair a device" shows a code of 8 digits. It counts once,
for 5 minutes, until 5 wrong ones were entered, a newer one is made or the dialog is
closed. It is only in the server's memory, and a wrong code gets the same answer
whether one is waiting or not. Who enters it at `POST /api/auth/pair` gets a browser
session of the owner's, a row of `auth_sessions` with the device's name in `device`. It
lasts a year, or until the device is removed or unpairs itself. Removing a device, or
turning a network off, ends every connection of other devices, event streams
included; those that may still come connect again by themselves.

**What a device can't do.** It is the owner, so it can start agents and with them do
what those may do on the computer. Not there for it at all (404) are the runs' and
workers' APIs and the automatic sign-in. And a paired session gets a 403
(`requireThisComputer`) for what would give it more, or outlast its removal:

- the settings of this section, and the codes;
- turning on full access to the computer (§10.1); it may turn it off;
- making an API key, and allowing an MCP client's sign-in;
- creating the GitHub App and connecting GitHub, because GitHub's answer leads to the
  address the app has on the computer.

An API key made on the computer works from other devices without pairing, at
`/mcp` too, with what a key can do anywhere. It isn't removed with a device.

**Encryption.** Tailscale encrypts what goes through it. In a local network it is
plain http: others there can read along, the session cookie too. The settings say so,
and the desktop and the Android app ask before the first connection. A page over plain
http isn't a secure context, so browsers leave out `crypto.randomUUID`, the
clipboard and notifications; `apps/web/src/lib/insecure-context.ts` replaces the first,
and copying.

Agents' containers can reach the computer's address in its local network, as they can
reach any other. The server treats them as another device there, so they get nothing
without a code or a key.

### 5.10 Updates

A server online is started anew from each new image by whatever runs it, e.g. Coolify, and its
external workers then follow by themselves. The steps for a person are in
[deploy.md](deploy.md#update). `server` mode only: the desktop app has installers.

**A build** is a published image. Its name is the tag of its commit, `sha-` and 12 digits,
and it says itself which it is and when it was made (`APEX_BUILD`, `APEX_BUILT_AT`). An
image that somebody built has no name, and then no worker follows it.

**Each push to `main` goes live**, by the workflow "Image": all tests, the image for both
processors, tests of the image, and only then the tags. Last it writes the image's name into the
Dockerfile of the branch `live`. Coolify watches that branch and hears of a push to it from GitHub, so
nothing here needs a token of Coolify's, and nothing that failed a test gets there. The
server can't restart itself: online it should have no engine's socket. A restart doesn't end
the runs of external workers (§5.6). Only one server may use the data at a time, so the old
one has to stop before the new one starts.

**The database is copied before a new version changes it** (`db/copy.ts`), to `before-update/`
in the data directory, because an older version can't open it afterwards (§5.5). Two copies stay. They are for
going back, not a backup. Without room for one the server starts all the same.

**The workers follow one at a time** (`worker-updates.ts`). The server goes first: it serves
workers of its own protocol version and the one before, but refuses a newer one. A worker says
its build, and whether it can replace itself, with every heartbeat; the answer names the build
it should become.

- **One without runs does it at once.**
- **A busy one goes on as always.** Replacing it takes that it stops claiming until its last run
  is over, and with every push that would be all day. So that only begins at a time of day, 08:00
  UTC unless an admin chose another in Server settings → Updates, when the worker has been behind
  since before then. "Update now" there begins it at once.
- **An update never cuts a run off on an external worker.** There is no time limit; after 3 hours of waiting
  the server admins get a message, as they do of a failure.

What the worker then does:

1. `downloading`: it pulls the image while its runs go on.
2. `waiting`: it claims nothing until its last run and image build are over. Its status is
   `preparing`, so a queued run says why it waits. When a run came during the download and it
   isn't the time for busy ones yet, the server takes the update back, and the worker goes on.
3. `replacing`: after the server heard that, it starts a helper container from the new image,
   `<its name>-updater`, with the engine's socket and no network. A process can't replace its own container.
4. The helper (`apexbuild replace-worker`, `packages/provider-container/src/self-update.ts`)
   creates a container with the options of the old one, stops the old one, starts the new one under its name, and waits up to 3
   minutes until that is connected. Then it deletes the old container and image. If the new one
   doesn't connect, the old one is started again. The server sees the old build
   after `replacing`, counts that as failed and tries again after 6 hours.

What the old container was started with is read back from the engine
(`replacement.ts`). An option that can't be carried over makes the worker say that it can't
update itself, and why, before anything is stopped. So do `APEX_IMAGE`, a worker that isn't in a container, and one without containers.

**The server names a build, never an image.** The worker makes the image's name itself, from
`ghcr.io/daethalus/apexbuild` and a name that looks like a build's. Otherwise whoever breaks into the
server could run anything as root on every worker's machine.

### 5.11 An agent's models

An agent has 1 to 5 models, each with the runtime that runs it, a thinking level
and a **priority** from 1, which goes first, to 5 (`RuntimeChoice` in
`packages/protocol/src/agents.ts`; the field is still called `runtimes`). A request
may leave the priority out: then it is the model's place in the list. Agents saved
before there were priorities are read the same way, so they keep their order.

- The next priority is used when the models before it can't run or fail before they
  wrote any of the reply (`packages/runner/src/chain.ts`).
- Models with the same priority take turns (round robin). `queueRun` decides the
  order with `apps/server/src/server/model-turns.ts` and stores it in the run's
  assignment, so the runner only follows a list. Whose turn it is stays in the
  agent's row (`model_turns`: the models that had one, the latest last). Runs are
  queued one at a time, so subagents started together are shared out too.
- Each priority has turns of its own, and a run takes one in all of them: which
  ones it will need isn't known when it is queued.
- **A session keeps its model.** Among models with the same priority, the one that
  wrote the session's last reply goes first and no turn is taken. Another model has
  none of the prompt cached, and another runtime can't read the transcript. So turns
  are taken by new sessions and subagents, not by every message.

Turns don't look at how much of a plan is used. A model whose plan is used up is
refused before it replies, and the run goes on with the next one.

## 6. Web contract

A static single-page app: Vite, React, React Router (history mode), Tailwind 4.
Same origin as the API, so requests use relative URLs.

- Components are copied from ApexAgent with their markup and classes unchanged.
- `@/lib/navigation` and `@/lib/link` replace `next/navigation` and
  `next/link` with the same API, so component code barely changes.
- URLs are the same as ApexAgent's, including its redirects, except where §11
  says otherwise.
- Nothing is loaded from another host: fonts, icons, syntax highlighting, math
  and diagrams are bundled.
- The server sends the app's files and the API's JSON with gzip
  (`apps/server/src/http/app.ts`), except to the browser on its own computer in
  `local` mode. Event streams, users' files and the runners' API go as they are.
- `vite dev` proxies `/api` and `/mcp` to the server on port 3000.
- `npm run test:e2e -w apps/web` builds everything and tests it as users use it
  (`apps/web/tests/e2e`): the built server with its worker and real runners on
  the scripted runtime, in both modes. A test fails on a console error, an
  unexpected 4xx or 5xx answer, or a request to another host.

## 7. Desktop contract

- The first start asks where to work, on this computer or on a server, in a page
  of the app's own (`src/pages/welcome.html`). No server is started before that.
  The choice is remembered (`mode` in `settings.json`).
- The main process starts the server as a child process in `local` mode, with
  Electron's own binary as Node (`ELECTRON_RUN_AS_NODE=1`), its data directory
  under Electron's `userData`, and a fresh launch token.
- It uses the same port on every start (47800, or the next free one, which is
  then remembered). The page's origin includes the port, and preferences and
  MCP client settings depend on it.
- The window opens `/api/auth/local?token=…` on that server, again when the
  local page lands on `/login`.
- The app names no page of the web app: it signs in at the start and after a
  restart of the server, and the server says where that leads (§5.3). "Back to
  ApexBuild" in the menu opens the server's `/`. A reload stays on the page, a
  session's in the middle of a run too.
- Closing the window hides it: its page, the server and the runs go on, and the
  app stays in the tray (macOS: the menu bar) with "Open ApexBuild" and "Quit".
  A click on the icon (not on macOS, where it opens the menu), on a notification
  or a second start shows the window again. Only quitting, there or in the
  application menu, ends the app. A Linux desktop without a tray (GNOME without
  its AppIndicator extension) shows no icon: starting the app again shows the window.
- It stops the server with the shutdown message, and kills its process tree
  after 10 seconds. The server removes its containers in that time, and doesn't
  wait for a download or a build.
- It gives the server its own environment, without `APEX_*`, `ELECTRON_*` and
  `NODE_OPTIONS`. From the login shell come `PATH`, what else says where Docker or
  Podman is (`DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, …) and `APEX_IMAGE`: an
  app started from the dock has none of it. The folders of Docker's and Podman's
  installers are searched last. Tests add
  `APEX_ENABLE_SCRIPTED_RUNTIME` with `resources/test-env.json`, the only name
  it may set.
- When another server still holds the data directory (an app that was just
  killed), the start is retried for 30 seconds. While something holds the usual
  port, the start waits up to 10 seconds for it before it takes another one.
- Nothing stays behind a killed app or server: the server stops when its IPC
  channel closes, and the bundled runner ends itself and its agent when the
  process that started it is gone. A container a killed server left is removed at the
  next start.
- The user can turn containers on, in the setup or later in Settings, where Docker or Podman is. Its image is asked for by
  the version of `apps/server`, so packaging fails when the app has another.
- Without them the local provider's isolation is `none`, so agents run guarded (§10):
  Claude Code has a shell only where its OS sandbox works, Codex runs on macOS
  and on Linux that allows its sandbox and refuses elsewhere, as on Windows, and
  Pi has files but no shell. The user can give agents full access to the
  computer instead (§10.1); then all three run everywhere with every tool.
- When the server can't start, the window shows its reason and the end of its
  log, e.g. for a database made by another development version (§5.5).
- The user can instead connect to an online ApexBuild server by URL, or to the
  desktop app of another computer that lets other devices connect (§5.9). It is checked with
  `GET /api/auth/options`, where `local` mode needs `pairing: true`. Plain `http` is only
  allowed to an address in a private network, after a warning unless it is one of Tailscale's. The window
  then opens that server's own web app. "Use this computer" and "Connect to a
  server…" are in the web app's menu under the user's name, and as links on the
  pages without it: signing in, the setup, and a page that failed. The dialog
  lists the recent servers.
- The application menu has no File menu. The folders of the logs and the data are
  under Help, Close and Quit under Window (on macOS Quit is in the app's own menu).
- Pages run with context isolation, sandbox and no Node integration. The preload
  script gives the pages of the server the window shows, local or remote, four
  things: whether that server is this computer's, a call that switches to this
  computer, one that opens the dialog to connect (`DesktopApp` in
  `apps/web/src/lib/desktop.ts`), and a `window.focus()` that also shows a hidden
  window. They take nothing from the page, so a server can't name the one to
  connect to. It has no other access to the machine, and any other page, like
  a provider's sign-in, gets nothing. The main process checks the sender of each call.
- The window's title is the page's (§11.1). Away from the server, at a sign-in,
  it is the host's name and the app's.
- Links to other origins open in the system browser. A sign-in the server
  starts (a redirect to a provider whose `redirect_uri` is on the server,
  GitHub's App pages, or a redirect from an `/api/` route) stays in the window
  until it returns, because its callback needs the window's cookies.
- In the packaged app the server and the runner are bundled JavaScript (ES
  modules), and the agent runtimes' native binaries are outside the asar
  archive: `resources/server/index.js` (from `apps/server/dist`, with
  everything it reads at run time, such as `database/`), `resources/web` (from
  `apps/web/dist`) and `resources/runner` (from `packages/runner/dist`).
- The runner's build bundles all its JavaScript into `index.js`, with the two
  files Pi loads from beside it (`image-resize-worker.js`,
  `photon_rs_bg.wasm`). Three packages can't be bundled and are copied to
  `resources/runner/node_modules`: the building machine's
  `@anthropic-ai/claude-agent-sdk-<platform>-<arch>` and
  `@openai/codex-<platform>-<arch>` (the binaries) and
  `@earendil-works/pi-coding-agent` (Pi's package folder, without its
  dependencies and its own bundle). The app sets `APEX_CLAUDE_PATH`,
  `APEX_CODEX_PATH` and `PI_PACKAGE_DIR` to them in the server's environment.
  In a checkout they are unset and the runner finds all three in
  `node_modules`. Codex's voice host and the source maps are left out.
- `ELECTRON_RUN_AS_NODE` must not reach the commands an agent runs: the server
  and runner remove it from those environments, and set it only when they start
  `process.execPath` as Node.

### 7.1 Mobile contract

The mobile app is only a client. It shows the web app of an online server, or of a desktop
app that lets other devices connect (§5.9), as the desktop app does when it is connected to
one, and runs no API, database, worker or MCP server. For now it is there for Android
(`apps/android`): one WebView in a little Kotlin, without a second user interface to keep up
with the first.

- The first start asks for the server. It is checked with `GET /api/auth/options`, as in the
  desktop app, and a server in `local` mode is refused without `pairing: true` in its answer.
  The last five are offered again.
- Plain `http` is only allowed to an address in a private network, and after a warning unless
  it is one of Tailscale's.
  Certificates the user installed on the phone are accepted, as in its browser.
- A page may go where the desktop app's may (`Navigation.kt` and `navigation.ts` are the same
  rules; change both). Away from the server, at a sign-in, a bar names the host and leads back.
  Google's sign-in is the exception: Google refuses it inside apps, so the app says so.
- What the web app opens in a new tab, a file for example, is a page in front of the first when
  it is the server's, and else opens in the phone's browser.
- A server that doesn't answer is a page of the app's own, which tries again by itself when the
  user comes back to it.
- Before the scripts of the server's own pages, and in no other page, the app runs
  `src/main/assets/bridge.js`. It gives them:
  - `window.apexMobile` (`MobileApp` in `apps/web/src/lib/mobile.ts`): `connect()`, which opens
    the app's screen to choose a server, and `followInbox({ enabled, muted })`. A page can't name
    the server to connect to.
  - `Notification`, which a WebView hasn't got, as notifications of the phone.
  - Saving a `blob:` with a `download` link, into Downloads.
- The phone's back button sends the page a cancelable `apex-back` event. The web app closes the
  dialog, menu or drawer in front and cancels it; else the app goes to the page before, or
  leaves the page running and goes to the background.
- While the app is closed, a job reads `GET /api/inbox` with the page's sign-in, about every 15
  minutes (Android's minimum), and shows what arrived since, by the choices `followInbox` last
  gave. It uses the tags of the web app's own notifications, so no item is shown twice. It ends
  when the sign-in does.
- In the app, Enter in a message is a new line, since a phone's keyboard has no Shift+Enter.
- The app and the server have different versions sooner or later: whatever is above must stay
  as it is, or be added to, once an app was released.

## 8. Online deployment

```sh
docker run -p 3000:3000 -v apexbuild:/data \
  -v /var/run/docker.sock:/var/run/docker.sock ghcr.io/daethalus/apexbuild
```

The steps for a person with a server are in [deploy.md](deploy.md), and how the image
is made and what the socket means in [runtimes.md](runtimes.md) §7. The first
account to register becomes the server admin, and registration then closes unless
an admin opens it.

One image (`Dockerfile`) is the server without an argument, an external worker (§5.6)
with `worker`, and what workers make containers from. It keeps everything in `/data`,
and holds the same three bundles as the desktop app, with the runtimes' own files at
`/app/agents`. It starts as root only to find the group of the engine's socket; the server
runs as the user `node` (1000) without capabilities. `tini` is process 1: it passes the
stop signal on and reaps what commands leave behind. A stop with live runs can take
longer than Docker's 10 seconds, so `compose.yaml` allows 60.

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

This is about the `local` runtime: the desktop app without containers, and development.
In a container or a sandbox agents have every tool, and nothing of this applies.

The local provider isn't a sandbox (isolation `none`), so the runner asks the
runtimes for the confinement `workdir`: no writes outside the working directory
and the run's temp folder, no reads of the home directory or `APEX_DENY_READ`,
no credentials in shell commands, no private network addresses. A runtime that
can't keep that on a host works without a shell or refuses the run; it never
runs commands unconfined. In `local` mode the user can lift all of this for one
agent (§10.1). Shell commands reach the sites in
`APEX_SHELL_ALLOWED_DOMAINS` (default: npm, PyPI and GitHub) and no others.

| Host | Claude | Codex | Pi |
| --- | --- | --- | --- |
| macOS | files, shell ◇ | files, shell ◇ | files ◇ |
| Linux that allows user namespaces | files, shell ✓ | files, shell ✓ | files |
| Ubuntu 24.04 as installed | files ✓ | refuses ✓ | files |
| Windows | files, no shell ◇ | refuses ◇ | files ◇ |
| ApexBuild's own container, default options | files; shell is offered but each command fails ✓ | refuses ✓ | files |
| ApexBuild's own container, with the options below | files, shell ✓ | files, shell ✓ | files |

✓ tried with the real binary and a fake model, on Ubuntu 24.04 (kernel 6.8) and
Docker 29. In the row "Linux that allows user namespaces" (Ubuntu 24.04 with the
profile below, as an ordinary user), `tests/guarded.test.ts` of each runtime's
package also tries to break each guarantee; in the other rows it was only whether
a command runs.
◇ from the documentation and source of Claude Code and Codex 0.179; not tried.
Unmarked: Pi's checks are in our own code and tested without a real host.

Claude on Windows: Claude Code's documentation says its sandbox isn't supported
on native Windows. Version 2.1.354 contains one, but its own messages say it is
behind a feature gate and needs an administrator to install it. The PowerShell
tool is never offered to a guarded run.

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
- **ApexBuild's own container**, with the `local` runtime chosen for its worker, which
  containers make needless: `bubblewrap` and `socat` in the image, the profile above on an
  Ubuntu host, and all three of these options (or `--privileged`, which is
  worse). They weaken the container's own isolation from its host.

  ```sh
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined
  ```

Two things both share:

- **Other programs' temporary files.** On Linux `/tmp` (and the server's temp
  folder, if that is another) is on the deny list, except the run's own folder in
  it. On macOS a command of either can still read the rest of the user's temp
  folder (`$TMPDIR` in `/var/folders`): Apple's own `git` and compilers look for a
  cache there, and nobody has tried whether they do without.
  `/var/tmp` can be read everywhere.
- **Git.** The runner turns credential helpers and prompts off with
  `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0` and `GIT_CONFIG_VALUE_0`. Guarded mode
  shows commands that setting whole; any other git setting from the environment
  may hold a password and is hidden, unless the workspace set it.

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
  the run goes on with the agent's next model.
- `.git`, `.codex`, `.agents` and `.aws` directly in the working directory are
  read-only, so `git init` fails there. Repositories in folders below it work.
- On Windows its sandboxes either can't deny reads, can't block loopback, or need
  an administrator to set them up.

How Claude is confined (`confinementOptions` in
`packages/agent-claude-sdk/src/index.ts`): the settings of Claude Code's own
sandbox, bubblewrap on Linux. Tried there with Claude Code 2.1.354, the search for
credentials once with each kind:

- Before a command runs, Claude Code refuses a path outside that it can see in
  it, and some shell constructs. What a script does only the sandbox stops,
  so that is what the tests use, also with the request to leave the sandbox.
- Everything is mounted read-only but the working directory and Claude Code's own
  temp folder. In place of the home directory and each `APEX_DENY_READ` path a
  command finds an empty folder. A write into that one reports success and is
  gone with the command: nothing reaches the disk, but the model may think so.
  The agent's environment text tells it to keep every file in its working directory.
- Commands have a process list of their own, so there is no `/proc` entry of
  Claude Code, the runner or the server, nor any of their descriptors.
- A Unix socket of a program outside, such as the user's D-Bus, may be visible
  but can't be connected to. The same holds for Codex.
- Direct connections fail, and the sandbox's proxy answers 403 for a
  loopback address.

`packages/runner/tests/guarded-shell.test.ts` runs both through the local
provider and a runner process, as the app does.

To repeat these tests: `scripts/guarded-tests.sh --setup`, then
`scripts/guarded-tests.sh`, on Linux as an ordinary user. It fails when the
sandbox doesn't work, where `npm test` skips. The GitHub Actions workflow
"Guarded mode", started by hand, does the same (written, not run yet).

### 10.1 Full access

In `local` mode the machine belongs to the one user, so Settings → This computer
has a switch, "Full access to this computer" (`WorkerSettings.fullAccess`, off by
default). It is there only while agents run directly on the computer: in
containers they have every tool anyway, and choosing containers turns it off. With
it, runs get the confinement `sandbox`, in which runtimes offer every tool without
approval, although nothing contains them. It counts for every agent: there is no
switch per agent or session and no list of folders.

| Host | Claude | Codex | Pi |
| --- | --- | --- | --- |
| Linux | all tools, Bash ✓ | all tools, shell ✓ | all tools, bash ✓ |
| macOS | all tools, Bash ◇ | all tools, shell ◇ | all tools, bash ◇ |
| Windows | all tools; PowerShell, and Bash with Git for Windows ◇ | all tools, PowerShell ◇ | all tools; PowerShell, and bash if there is one ◇ |

✓ the real runtime ran a command that wrote outside the working directory
(`tests/full-access.test.ts` in each runtime's package; the model is fake).
◇ from documentation and source, not tried.

**Who gets it.** The server decides when a runner fetches its job. All of these
must hold: `local` mode, isolation `none`, not a director, the switch was on when
the run was queued, and it still is. So turning it off reaches every
run that hasn't started, and turning it on counts from the next run queued: a run
already in the queue has instructions from before the user looked. A run that has
started keeps what it got. The runner takes only `fullAccess: true`; anything
else is guarded. Model checks and titles run no tools and don't change.

**Who can turn it on.** Only a signed-in browser session, like every setting of a
worker (`PATCH /api/workers/:id/settings`), and only on the computer itself: a paired
device (§5.9) can turn it off, not on. An API key, an MCP client's token and
the platform tools can't. They can still change agents, whose runs then have it
too. In `server` mode it is refused for everyone, and a stored value reads as false.

**What it doesn't stop.** Whoever may start an agent can use its access: a
manager that delegates, the director, a workflow, an API key, an MCP client.
ApexBuild itself hands merge conflicts to the user's oldest worker. And an agent
with full access can read and write ApexBuild's own database and keys, so it can
turn the switch on again after the user turned it off.

**The user's own setup.** None of it is loaded: Claude Code runs without setting
sources, Codex with a private `CODEX_HOME`, and Pi with settings in memory, so
settings, hooks, MCP servers, memory, instructions and skills stay out, also those
in the working directory. What does reach a run:

- the user's sign-in, when the workspace has no model secret for that provider
  (one Codex refreshed goes back to its file, §5.3);
- an organization's managed Claude Code settings, which can't be turned off;
- the shell's startup files, such as `~/.bashrc`: Claude and Codex read them
  before a command, so what they export and alias is there;
- the user's own git, SSH and cloud sign-ins, for any program that looks for them.

**Credentials in its shell.** Commands get no model credentials, with full access
or without, also those of subagents and background commands. The workspace's own
environment variables do reach them; one can't have the name of a model
credential (settings refuse it and the runner skips it). A runtime's own process
gets only the credentials it can use. The same holds in containers and sandboxes.

| | How | Tested |
| --- | --- | --- |
| Claude | reads its API key or OAuth token from a pipe and closes it, so it is in no environment and no descriptor a command can open | ✓ Linux, ◇ macOS |
| Claude with `ANTHROPIC_AUTH_TOKEN`, or on Windows | the variable stays in Claude Code's environment; a hook unsets it at the start of each command | ✓ Bash on Linux, ◇ PowerShell |
| Codex | `shell_environment_policy` in the run's `config.toml` | ✓ Linux, ◇ macOS and Windows |
| Pi | a hook of its shell tools removes them | ✓ bash, ◇ PowerShell |

That stops `env`, not an agent that goes looking. Nothing separates it from
other processes and files of the same user, so with full access or in a container
it can still read:

- the run's `CODEX_HOME/auth.json`, when Codex signs in with ChatGPT;
- `/proc/<pid>/environ` of Codex (its one key, except an OpenAI API key, which it
  gets over its protocol and keeps in memory), of Claude Code with
  `ANTHROPIC_AUTH_TOKEN`, and of the runner and the server (the credentials they
  were started with, not the workspace's model secrets, which come over HTTP);
- the user's own sign-ins (`~/.claude`, `~/.codex`, `~/.pi`, the keychain), the
  memory of these processes, and in `local` mode ApexBuild's database and keys.

The run token and the worker token are never in the environment.

**Masking** (`packages/runner/src/redact.ts`) is the second line of defense, for
events, titles, errors, logs, run issues, saved transcripts and what is passed to
platform tools (there only model credentials). It knows the workspace's
variables, the run's model secrets, the credentials in the runner's environment
and in the three sign-in files above, and the tokens Codex refreshes during a run.
16 characters in a row of a model credential are enough, also JSON-escaped,
URL-encoded, in base64 or over several lines; a workspace variable has to appear
as a whole. It doesn't recognise other encodings, shorter pieces, a sign-in Claude
Code refreshed in the keychain or its file during the run, or what the agent
writes to files, commits, uploads or sends over the network.

## 11. Account home: sessions, tasks and the inbox across workspaces

People work in several workspaces at once, so sessions, their own tasks and their
inbox are on the account's pages, not inside one workspace. This is where ApexBuild
leaves ApexAgent's layout on purpose. The style stays: same components,
classes, spacing and words.

### 11.1 Pages

A session and a task are named by their id alone. A page that shows a
workspace itself still names it, because that is what the page is about.

| URL | Page | Sidebar |
| --- | --- | --- |
| `/` | Overview | account |
| `/sessions` | New session | account |
| `/sessions/all` | All sessions, of every workspace and the director | account |
| `/sessions/:id` | Any session the user may read: a chat, a director session, a task's conversation, a subagent's or workflow's transcript | account |
| `/inbox` | The user's one inbox, with the notifications of every workspace. `?workspace=` (a slug) shows one's, `?item=` opens an item | account |
| `/tasks` | Every task assigned to the user, of every workspace | account |
| `/tasks/new` | New task, with a workspace select | account |
| `/tasks/:id` | One task | account |
| `/knowledge`, `/settings/…` | as before, plus `/settings/archived-sessions` | as before |
| `/:workspace` | opens `/:workspace/tasks` | – |
| `/:workspace/tasks` | The workspace's board, with everyone's tasks | workspace |
| `/:workspace/{workflows,knowledge,agents}/…` | as before | workspace |
| `/:workspace/{general,repositories,connectors,environment-variables,image,members}` | The workspace's own settings, a page each. Members see Repositories, Environment variables and Image, admins all; `local` mode has no Members | workspace |

- Gone: `/director/…`, `/:workspace/sessions/…`, `/:workspace/tasks/new`,
  `/:workspace/tasks/:id`, `/:workspace/inbox` and
  `/:workspace/settings/archived-sessions`. No redirects: nothing was released
  with them.
- A workspace has no settings screen: what was at `/:workspace/settings/…` is in
  its sidebar with its other pages, and the old addresses lead there.
- The slugs `sessions`, `tasks`, `inbox` and every other first segment the app
  or the server uses are reserved.
- Account sidebar: Overview, Inbox, Tasks, Knowledge. On every page the list of
  sessions follows (New session, which stays in place while the rest scrolls,
  then Pinned, Recent, View all). New session, a
  session's row and View all are marked while their page is shown.
- The menu beside Recent narrows it to a workspace or the director, to a status
  and to the last days, groups it (by workspace, date or status) and sorts it
  (by last activity, date started or title). This browser remembers it, and the
  button stays marked while a filter is set. The filters are the server's, so
  the list has the last 20 that pass them, not what they leave of the last 20.
  Pinned sessions stay whatever is chosen.
- Workspace sidebar, one list: General, Tasks, Workflows, Agents, Knowledge,
  Repositories, Connectors, Environment variables, Image, Members, Account home.
  Settings the user may not open are left out. The app's texts name a page
  "Workspace → Image".
  New session is only on the account's pages.
- The top of both is one menu, named after the place the user is in:
  "ApexBuild" on the account's pages, else the workspace. It is where the
  workspaces are listed, by organization in `server` mode, and they open
  `/:workspace/tasks`. Account home is in it too. The current place is marked, and
  picking the current workspace stays on the page.
- The inbox's unread count is at its link in the account sidebar, and in a
  workspace at Account home, which leads to it. The overview's table has the
  count of each workspace, which opens the inbox with only its items.
- In the inbox every item says which workspace it is about. With two or more
  workspaces it has the workspace select as a filter; "Mark all read" and
  "Archive all" then change only the chosen one's items.
- Both sidebars are the same shell with other content. Pages use one header and
  one way to open the sidebar on a phone.
- Desktop notifications are shown for the inbox's new items, on every page.
- The browser's tab says what the page shows: `<what> · ApexBuild`, and
  `<what> · <workspace> · ApexBuild` on a workspace's own pages. `<what>` is the
  name of the session, task (`#4 Title`), article, workflow or agent, else the
  page's.

### 11.2 The workspace select

The composer of a new session has a workspace select in front of the agent
select, made of the same parts: same button, same dialog with a search field,
same rows.

- First the **Director**, "Works across every workspace you can open". Then the
  workspaces, by organization in `server` mode. Last "Create workspace".
- Picking a workspace loads its agents and picks its default manager. What the
  user typed and attached stays.
- Picking the Director replaces the agent select with the autonomy menu. The
  director takes no files, so there is no paperclip, and with files attached the
  message isn't sent and the composer says why.
- The last choice is remembered in this browser, else it is the first
  workspace, else the Director. A workspace the user loses while its form is
  open leaves nothing chosen, never the next one: the message would go to a
  workspace they didn't pick.
- An existing session shows the same select, disabled: a session stays where it
  was started.

One screen shows every session, the director's too. What a kind of session
can't do is hidden there (a director has no files, no queue, no repositories,
no subagent panel). Rows of sessions say which workspace they belong to, or
that they are the director's. `/sessions/all` filters by it.

The new-task form has the same select, without the Director, among its other
properties. Changing it keeps the title, description, status, priority and an
assignee who is a member there too; labels are the workspace's, so they go.

### 11.3 The workspace of a page

`useWorkspaceSlug()` is still what components ask. It answers with the
workspace the page provides (`WorkspaceScope`, filled from the loaded session or
task, or from the select), else the URL's. Links to sessions and tasks come from
`sessionHref(id)` and `taskHref(id)` in `lib/workspaces/links.ts`, and never
name a workspace.

Where this is in `apps/web/src`:

- `pages/app-layout.tsx`: `AppLayout`, once for everything behind sign-in. It
  holds what both sides share (user, workspaces, sessions, inbox).
  `AccountLayout` is the account's sidebar. A new account page is a route under
  it in `routes.tsx`; a first segment of its own goes in `ACCOUNT_SEGMENTS`.
- `components/app-shell.tsx`: the one shell. `components/shell/` has its two
  sidebars, `components/workspaces/workspace-switcher.tsx` the menu at the top.
- `lib/page-title.tsx`: `useTitle`, the only thing that names the tab. Pages
  use it through their `PageHeader` (`tabTitle` where the heading isn't just
  text), those without one call it. It is an effect, so a page that is kept
  alive but hidden doesn't name the tab, and does again when it is shown.
- `components/workspaces/workspace-select.tsx` and
  `lib/workspaces/workspace-choice.ts`: the select and its remembered choice.
- `components/tasks/tasks-view.tsx`: the one board and list. `tasks-screen.tsx`
  gives it a workspace's tasks, `my-tasks-screen.tsx` the user's own;
  `use-task-list.ts` loads and changes them. While a manager works on one of
  the tasks shown, the list is read again every few seconds.
- `components/sessions/sessions-provider.tsx`: what the sidebar shows of the
  sessions, not all of them: the pinned ones, the last 20 others and, for its
  header, the one whose page is open. `lib/sessions/recent-view.ts` has the
  choices of Recent's menu and applies them to what is loaded too. `/sessions/all` reads its own list, 50
  more with each "Show more"; "Select all" ticks the ones shown, and says so.
- `components/chat/drafts.ts`: what is written in a session and not sent, text
  and files, in memory. It outlives the page, of which only the last few are
  kept alive, and goes when the session is deleted, when someone signs out or
  when the page is loaded again.
- `lib/sessions/client.ts`, `subscribe`: a session's event stream. Over
  HTTP/1.1 a browser has six connections per server for all its tabs, so a tab
  hidden for five seconds closes its stream. Shown again it continues after the
  last event it saw, or loads the session again when the log no longer goes back
  that far.
- `lib/tasks/opened-from.ts`: the list a task or the new-task form was opened
  from. It is kept with the history entry, so the URL needs no workspace, and
  says where Escape and the breadcrumb lead and which workspace the form starts
  with. Without it (an address, a new tab) a task leads to its workspace's
  board, and the form starts like one opened from `/tasks`.
- `components/chat/chat-screen.tsx`: the screen of every session.
  `use-chat-session.ts` loads and follows it, `chat-composer.tsx` and
  `chat-header.tsx` are its parts.
- `components/chat/conversation-messages.tsx`: the messages, here and on a
  task's page. They render with every key in the composer and every word that
  streams in, so each message and each segment of a reply is memoized. A prop
  that is new each time (a function, a set, the clock) undoes that for all.
- `components/chat/earlier-messages.tsx`: a session opens with its last 60
  segments on the page. The ones before follow, 60 at a time, as the reader
  scrolls up, and all of them with Ctrl+F or ⌘F, for the browser's search.

`WorkspacesProvider` reads the workspaces again when a request for one of them,
a session, a task or a run answers 404, and when `GET /api/inbox`, which the app
reads every half a minute and when the window gets the focus, counts other
workspaces than it knows. So one lost or added elsewhere needs no reload. A new
name shows with the next read.

`/tasks` differs from a workspace's board in this:

- Cards and rows show the workspace's tile and name (on a card in place of the
  assignee, who is always the user), and the filter has the workspaces in place of the
  assignees.
- Its filter offers the labels in use, under their workspace's name.
- The members and labels a task's menu offers are its workspace's, loaded once
  per workspace when a menu first needs them.
- A task handed over or unassigned leaves the page, with a notice that links to
  it. "+" opens the form instead of adding in place. Labels aren't managed here.
- Archiving a column is one request per workspace. When some fail, the message
  says how many tasks were archived and in which workspaces they weren't.

### 11.4 API

A session or task is found by its id. The guard loads it, checks that the
caller can open its workspace *now*, then applies the rules it had before
(`session-access.ts`). One the caller may not see is the same 404 as one that
doesn't exist. A director session is only its owner's, and its anchor workspace
is never shown: `workspace` is null. Its runs are in no workspace's numbers, run
issues or escalations: they count in the totals of its owner's overview.

| Request | Body → response |
| --- | --- |
| `GET /api/sessions?workspace=&archived=` | `AccountSessionsResponse`: the caller's chats and director sessions, by last change. `workspace`: a slug or id, or `director`. `archived=true`: only the archived ones, last archived first |
| `GET /api/sessions?limit=&workspace=&archived=` | the first `limit` of the same, and `total`: how many there are |
| `GET /api/sessions?recent=&open=` | what the sidebar shows, by last change: every pinned session, the last `recent` others, and the session `open` when it is in the caller's list |
| `GET /api/sessions?recent=&open=&workspace=&status=&days=&sort=` | the same, with the last `recent` of those that `RecentSessionsQuery` leaves. `status`: `working`, `completed`, `failed` or `cancelled`. `days`: changed in the last so many times 24 hours. `sort=created`: the last ones started, instead of changed. The pinned ones and `open` are there regardless |
| `POST /api/sessions` | `CreateAccountSessionRequest` → 201 `{ session: AccountSession }` |
| `POST /api/sessions/bulk` | `BulkSessionsRequest` → `BulkSessionsResponse`, across workspaces |
| `GET /api/sessions/:id` | `{ session: AccountSessionDetail }` |
| `PATCH /api/sessions/:id` | `AccountSessionPatch`, one field at a time → 204. Replaces `/archive` and `/pin` |
| `DELETE /api/sessions/:id` | 204 |
| `…/:id/{events,files,progress,pull-requests,pull-requests/merge,queue/:messageId,runs,stop,subagents/:subId/cancel}` | as under a workspace before, for every kind of session that has it |
| `POST …/:id/queue/:messageId` | 202 `SendQueuedResponse`: the message goes to the agent that is replying (§11.5). 404 when it isn't queued. `DELETE` takes it back; 409 once it is on its way to the agent |
| `POST /api/runs/:id/cancel`, `GET /api/files/:id` | as under a workspace before |
| `GET /api/tasks?archived=` | `AccountTasksResponse`: the tasks assigned to the caller, and their workspaces' labels, each with its `workspaceId`. `archived` as on the board |
| `GET /api/tasks/:id` | `AccountTaskDetailResponse` |
| `GET /api/inbox?workspace=&archived=` | `InboxResponse`: the caller's items of every workspace they can open, newest first, each with its `workspace`, and the unread `counts` of all. `workspace`: only that one's (a slug or id). `archived=true`: the archived ones, last archived first |
| `PATCH /api/inbox` | `InboxActionRequest`: `read-all` or `archive-all`, of every workspace or of `workspace` |
| `PATCH`, `DELETE /api/inbox/:id`, `POST /api/inbox/:id/restore` | `{ unread }`, archive, and back from the archive |
| `PATCH`, `DELETE /api/tasks/:id`, `…/:id/{comments,comments/:commentId,session}` | as under a workspace before |

- `POST …/:id/runs` in a director session answers like in a chat, but never
  queues: while a run works it is a 409, as before. A message with files is a
  400.
- What a session of this kind can't do is a 409 that says so: files, the queue,
  pull requests and subagents of a director session; `autonomy` of a chat;
  pinning, archiving or deleting a task's conversation or a transcript; writing
  in a transcript.
- Someone who may only read a session (a task's conversation of another member,
  a workflow's transcript) gets the 404 for every change, except `runs` on a
  task's conversation: 403, as before.
- Archiving and restoring are an `archive-updated` event of the session, for
  whoever has it open. They are no change of the conversation: `updatedAt` stays.
- An inbox item has the title of its session, `sessionTitle`, when the caller's
  own list has that session.
- Archiving stops the session's run, a director's too. Pinned sessions are not
  first in the list: `pinnedAt` says which they are.
- `workspace` naming one the caller can't open is a 404; an unknown value of
  `archived`, `status` or `sort` is a 400. `GET /api/tasks` is ordered by last change.
- These stay under `/api/workspaces/:workspace`: `chat/options`, `tasks` (list
  and create), `tasks/archive`, `tasks/labels/…`, and everything else.
  `/api/director` keeps the director's settings.
- These are the only addresses: nothing under `/api/workspaces/:workspace` or
  `/api/director` answers for a session, a run, a file, one task or the inbox.
  `tests/access-by-id.test.mjs` has a rule for every route by id and fails for
  one without, or for one under the old addresses.
- Every link the server writes (tool results, escalations, inbox, the watchdog,
  built-in articles and instructions) is `/sessions/:id` or `/tasks/:id`.

### 11.5 Messages while an agent replies

What someone writes in a chat or a task's conversation while a run works is
stored in `queued_messages`, apart from the conversation. There are two ways on
from there:

- **Queued** (Enter): it joins the conversation when the run ends and starts a
  run of its own. Until then it can be taken back.
- **Sent to the agent** (Ctrl+Enter or ⌘+Enter, "Send now" on a queued one, or
  `steer: true` in `POST …/:id/runs`): the agent of the run in progress reads it
  between two steps of its reply. Until it has, the message is `steering` in the
  queue, and can't be taken back.

Ctrl+Enter with nothing written sends all that is queued, in order.

How a sent message gets to the agent:

1. The server notes the run on the message (`steer_run_id`) and sends the runner
   a `message` command, on `GET /api/runner/runs/:id/commands`. A runner that
   connects late or again gets all its agent hasn't read; it knows them by their id.
2. The runner downloads the message's files, then gives it to the runtime
   (`AgentContext.steering`).
3. When the model has read it, that is when its first output after the message
   begins, the runner ends the reply's current message and reports
   `user-message-read`. Only then does the server take it out of the queue and into the
   conversation, after what the agent had written until then. What the agent
   writes next is a new message of the same run.

**Nothing sent is lost.** A message no runtime reported as read is still in the
queue when its run ends, however it ended, and starts the next one. The
others sent to the ended run are then sent to that one. A run being
stopped takes no messages. The runtime of the agent's next model gets the
ones the one before it didn't read, and once one is read there is no change of
runtime any more, as after the first text.

| Runtime | How it takes a message |
| --- | --- |
| Claude | Streaming input of the Agent SDK. A command that runs in the foreground is moved to the background, so that the message doesn't wait for it; the run waits for that command at the end, up to 10 minutes |
| Codex | `turn/steer` of `codex app-server`, which the adapter runs its turns with: `codex exec`, and so the Codex SDK, take nothing during a turn. It reads after the running command |
| Pi | `session.steer`. It reads after the running tool calls |

A director has no queue: a message to it while it works is a 409. Transcripts
of subagents and workflows are read-only.
