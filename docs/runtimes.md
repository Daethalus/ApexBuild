# Where agents run: goals and design

What ApexBuild runs agents in, now and later, and the contract between the
parts that do it. Like [architecture.md](architecture.md), it is binding: if the
code has to differ, change this document in the same commit.

**Status (2026-12-28).** §1 is the plan agreed with the product owner. §2 to §7
are being built. What was tried on a real machine, and what was not, is in §8.

## 1. Goals

### Comes with ApexBuild (this repository)

| Runtime | Access agents get | What runs them | Status |
| --- | --- | --- | --- |
| **Default** | Full, inside a container | Docker or Podman: one container per run, from an OCI image | now |
| … with **sandbox** on | Full, inside a micro-VM | BoxLite, started through the same Docker or Podman. Needs `/dev/kvm` | now |
| … with **GPU** on | Full, plus the machine's NVIDIA GPUs | Docker or Podman with GPU passthrough | now |
| Default on **Windows** | Full | WSL, and MXC | next session |
| **Local** | Limited (guarded, architecture.md §10) | A process on the machine. For development and tests | exists |
| **Kubernetes** | | On top of the OCI images | later, not designed |

The default is the self-hosting option. It isn't a full sandbox unless the
sandbox is turned on: a container shares its host's kernel.

### Comes as plugins

Other providers: Boat, Railway, Cloudflare and more. To be decided, not started.
They will implement `SandboxProvider` (`packages/provider`), so nothing outside
that contract may assume Docker.

### Always closed source

Apex's own host service: a closed plugin that runs only on Apex's premises, with
Firecracker micro-VMs for full isolation. To be decided, not started. No code or
document of it belongs in this repository.

### Rules for all of them

1. **Settings are in the app, not in the environment.** Turning the sandbox or
   the GPU on is a switch on the worker's settings and needs no new deployment.
   A worker's environment holds only what it needs to find its server.
2. **The worker's deployment brings everything.** Nothing is installed by hand
   except Docker or Podman, and for a GPU its driver and NVIDIA's toolkit.
3. **No silent downgrade.** A worker that can't do what its settings say takes no
   runs and says why. It never runs an agent with less isolation than was chosen.
4. **Workspaces choose their image**, or use the default one (§4).
5. **The desktop app can use the default runtime too.** It needs Docker or
   Podman (and WSL on Windows). Without them it has the local one.

## 2. Settings

`WorkerSettings` in `packages/protocol/src/worker-settings.ts`. They are stored
per worker on the server (Server settings → Workers; in the desktop app the same
page shows this computer alone). The worker gets them with every heartbeat.

- A new worker starts with `defaultWorkerSettings(mode)`: containers online,
  `local` in the desktop app, whose setup asks for one or the other first
  (architecture.md §5.3).
- `fullAccess` is the desktop app's switch for agents that run directly on the
  computer (architecture.md §10.1). It is refused online and with containers.
- `slots`, `enabled`, `priority`, `fullAccess`, `repositoryCopies` and `sessionData` count at once. Any other change makes a new provider for
  the runs claimed from then on. The old one keeps its runs, and closes after the last.
- Providers are made one at a time, whatever changes meanwhile, and only for the
  newest settings; one that was overtaken is closed. So two providers of one
  worker may be open at once, the old one with runs. The new one must leave the
  old one's containers alone: what a predecessor left is removed only by the
  first provider of a process.
- Making a provider that failed is tried again after 5 seconds, then less often,
  up to a minute, and at once when the settings or the capabilities change. A
  capability the settings need that goes away (Docker stops) is a problem too;
  the provider is made anew when it is back. The worker looks every 5 minutes,
  every 30 seconds while there is no engine, right after a provider was made, and
  when a run can't be created: then the server hears of a stopped engine before it
  gets the run back, so the run waits instead of failing.
- **Slow isn't gone.** An engine that refuses is down, and its provider is given up. One that
  gives no answer in time may only be busy: a slow disk that writes a large image makes every
  container wait. Then the worker says that it is too slow and takes no new runs, but the
  provider stays, with its runs and the image it builds, and the worker looks again every 30 seconds.
- The worker reports `capabilities` (what its machine can do, each with a reason
  when it can't) and `status` (whether the settings are applied). The page offers
  a switch only where the capability is there, and shows the reason otherwise.
  `WorkerInfo.revision` beside `status.revision` says whether the worker has the
  newest settings. The worker follows what the server says, also a lower revision: that
  server got an older backup back.
- Only a `ready` worker claims, and only when its status is about settings at least
  as new as the last change to how runs are made: until then it would still make
  them the old way. While none is ready, a waiting run says why in its session,
  with the worker's own message.
- Sandbox and GPU exclude each other: BoxLite has no GPU passthrough.
- Settings change only from a signed-in browser session, not with an API key: an
  agent that has one could otherwise turn its own sandbox off.

Gone from the environment: `APEX_WORKER_SLOTS`, `APEX_LOCAL_SANDBOXED` and
`APEX_WORKER_DRAIN_MS` (25 s, fixed). An external worker needs `APEX_SERVER_URL`
and `APEX_WORKER_TOKEN` alone. `APEX_IMAGE` may name ApexBuild's own image, for a
machine without access to the public one; otherwise it is found by itself (§3).

## 3. Containers (`packages/provider-container`)

**Engine.** The `docker` or `podman` command, called without a shell
(`ContainerEngine` in `packages/provider/src/engine.ts`). The image ships
Docker's client with buildx; it also drives Podman through Podman's
Docker-compatible socket. On a machine where the worker is an ordinary process,
its own `docker` or `podman` is used.

**ApexBuild's image** (`apexImage`) has three uses: the runner's files, the
helper containers and the default image. It is `APEX_IMAGE`, else the image of
the container this process runs in, else `ghcr.io/daethalus/apexbuild:<version>`,
or `apexbuild:dev` in a checkout (`npm run image` builds it). `detect` finds it and
never pulls it: until it is there, what only a container can tell (KVM, the GPU) is
reported as not known yet (`Availability.unknown`). That is no fault: it doesn't
stop the provider that finds it out, and the page says how to get there.

**The runner isn't in the workspaces' images.** Node, the runner and the agent
runtimes are in a read-only volume, filled from ApexBuild's image, one per worker
and version of it, mounted at `/opt/apex`. It is filled beside its place and
renamed, so it is there completely or not at all. So a workspace's image needs nothing from
ApexBuild, and an update doesn't rebuild it. It has to be Linux with glibc for
the machine's processor: Alpine's musl can't run the agents' binaries. It also
needs a shell, libstdc++, and git 2.31 or newer. That is checked in a container when
the image is prepared, with a message that says what is missing. Certificate
authorities come from ApexBuild's image when the image has none.

**A run** is one container:

- its command is a launcher on that volume, with an init as process 1. The token
  goes in on stdin, never in the container's configuration, a label or a file, and
  so do the model credentials and proxy settings from the worker's environment;
- the user is root inside the container, so an agent can install packages. No
  added capabilities, no raw network packets (`NET_RAW`, with which it could pass for
  another container), not privileged, and never the engine's socket. With a
  rootless engine that root is the ordinary user;
- isolation is `container`, so agents run with every tool (architecture.md §10);
- the working directory `/workspace` is the session's volume (§5). `HOME` and
  `TMPDIR` are outside it and go with the container;
- CPU and memory limits as set; a limit that killed the run is named in its error;
- it ends at the run's deadline, also when no worker is left to end it;
- what it shares with other runs, the runtime volume and the relay's directory, is
  mounted read-only: an agent that is root could otherwise put its own socket in the
  relay's place and collect the others' tokens. And with `nocopy`: should such a volume be
  gone, the engine would otherwise fill the new one from the run's image;
- it may have 32768 processes, so that a fork bomb ends at the container (not with
  a rootless engine, which can't always set it).

A worker doesn't take over a predecessor's containers: at its start it removes
those with its labels. As before, a worker's runs end with it. After a change of
settings two providers of one process live side by side, so containers also carry
the process (`INSTANCE_LABEL`), and a provider leaves those of its own process alone. That
holds for both kinds: whichever provider starts first in a process removes what an
earlier process left of containers and sandboxes, and none removes what the other
one of its own process uses. A provider that is given up while it is made (its
`signal`: the settings changed, the worker stops) leaves nothing the next start
doesn't remove.

**Labels.** They are defined once, in `packages/provider/src/engine.ts`. Everything carries the installation's id and the worker's
(`INSTALL_LABEL`, `WORKER_LABEL`). Both must match before anything is removed: one
Docker may serve several ApexBuilds and the user's own containers. A pulled image can't
get labels: a workspace's image is known by the name `localhost/apex-<hash of
both ids>:<image id>`, and deleting it only drops that name from an image the
machine has under another one. `build.apex.role` says what a thing is for (`EngineRole`).

**Reaching the server.** Runs never need a route to it. The worker relays: every
container finds a Unix socket at `/run/apex/relay.sock`, the launcher listens on the
container's loopback and passes on to it. The relay forwards `/api/runner/*` and
nothing else. It is one filter for containers and sandboxes (`relay-server.ts`), and
written for hostile clients: it reads the path strictly, drops what claims to come from a
proxy, limits the requests of one token and the connections without one, and never
lets a client change how a request is framed on the connection to the server. Whose
token it is, the server checks. Where the socket comes from depends on where the worker is:

- a process on the engine's own Linux machine: the worker's socket, in a directory
  mounted into the container;
- in a container itself, which can't get new mounts while it runs: a small helper
  container joins the worker's network (`--network container:<worker>`), answers on a
  socket in a named volume, and passes on to a port on the worker's loopback;
- outside of Docker Desktop's virtual machine: the same helper, which reaches the
  machine's loopback as `host.docker.internal`;
- outside of Podman's: the same helper without any network. It passes the connections
  on over its own stdin and stdout, which the worker holds (`guest/tunnel.mjs`).
  `host.containers.internal` leads to the machine's loopback only with Podman's
  user-mode networking. On Windows that is off by default, and the name is the
  address of WSL's switch, where the worker doesn't listen. The helper has no log:
  its output is the runs' traffic, with their tokens;
- where one of these two doesn't get through, the other is tried;
- where the first way is blocked (SELinux, Docker as a snap): the same helper in the
  machine's own network.

A container tries the way out at the start; when it doesn't get through, the worker
has a problem that says so. The helper ends with the worker, and is started again
when it ends before.

**Network.** Open, as the default runtime promises full access: the internet, and
the networks the machine reaches.

**GPU.** `--gpus all` for Docker, `--device nvidia.com/gpu=all` for Podman (with SELinux's
labels off, as NVIDIA's instructions say). The
capability is checked by starting a container with it. When the GPU stops
working the worker has a problem (rule 3), it doesn't go on without.

How busy the GPUs are, for the overview, is what one `nvidia-smi --loop` prints
(`packages/provider/src/gpu-load.ts`): it goes on for as long as the worker, because each start
of it can take seconds. A machine that has the command is asked directly, whatever the
settings are. A worker in a container has none itself, so with the GPU on its provider keeps a helper
container with it (role `gpu`: no network, no log), which ends with the worker.

**The build cache.** Dockerfile builds fill the engine's own cache, which everybody on
that engine shares. Docker can't tell whose an entry is, so ApexBuild never prunes it: it
would delete other people's. Docker does it itself, from Engine 28.2 on without being
asked, before only when it is turned on. An admin limits it in
`/etc/docker/daemon.json` and restarts Docker:

```json
{ "builder": { "gc": { "enabled": true, "defaultKeepStorage": "20GB" } } }
```

`docker system df` shows its size, `docker builder prune` empties it. With Podman's own
command, ApexBuild labels the layers of its builds and deletes those older than 14
days. Through Docker's client Podman can't label them; there `podman image prune` is
left to the admin.

## 4. Images

`packages/protocol/src/workspace-image.ts`. Workspace → Image:

- **Default**: the worker's default image, ApexBuild's own unless an admin set
  another. It has git, Node, Python, a compiler and the usual command line tools.
- **From a registry**: any image the machine can pull. Private registries work with
  the sign-in of the engine's command, where the worker runs (`~/.docker/config.json`; a
  worker in a container needs that file mounted); ApexBuild stores no registry
  passwords yet.
- **A Dockerfile** in one of the workspace's repositories, with its folder and branch.

Each worker makes the image itself; ApexBuild has no registry.

1. Saving, or Rebuild, gives the image a new id. The server lists the ids it wants
   in the answer to each heartbeat: for every workspace the worker serves the
   current one, and the last one that was ready.
2. The worker pulls or builds one at a time, beside its runs, reports each state and
   sends the log. For a Dockerfile it makes a fresh clone, with a token for that
   repository alone, of the person who saved the setting. The token never gets
   into the build.
   A failure that sounds like the network's is tried again with growing pauses, a
   build that got as far as its own commands at most three times. Any other
   waits for a new commit, a new version, or the worker's next start.
3. A run is claimed only by a worker that has an image of its workspace ready, the
   newest one it has. Until then the run waits and its session says why ("The
   workspace's image is being built", or how the build failed).
4. Every 10 minutes the worker asks for the branch's newest commit and builds again
   when it changed. The engine's cache makes that quick when the Dockerfile's
   files didn't. Runs use the old image meanwhile, also when the new build fails:
   the worker goes on reporting it as `ready`, with its old commit, or its runs
   would wait, and says in `error` what went wrong with the new one.
5. What the server no longer lists is deleted, but not while a run uses it.
6. **On a schedule**, when an admin sets one: a time of day, days of the week and a
   time zone (`RebuildSchedule`). The run sweeper then gives the image a new id, as
   Rebuild does, and marks it `fresh`: workers build it from the newest base image and
   without their cache, which would otherwise answer a `RUN git clone` or `npm ci` with
   what it fetched the first time. So the base image has to be in a registry, one that is
   only on the machine isn't enough. An image from a registry is pulled again, as always.
   - Only the version's first build is from scratch. New commits build on its steps.
     Podman takes any cached step that matches, not the newest, so after such a build
     the worker deletes its older steps that no image stands on. Through Docker's client
     it can't (§3): there a new commit may bring an older step back until the next time.
   - Runs use the image before it meanwhile, also when the build fails: the next one is
     tried at the next time, or as in 2.
   - Times that passed while the server was off count once, when it is back. A worker
     that was away builds when it returns. Setting a schedule starts nothing.
   - A time the clocks skip as they are set forward comes as much later; of one they show
     twice, the first counts.
   - The default image has no schedule. One that was set stays for the next own image.

A worker that reports images reports its status too: what an earlier process of it
had ready doesn't count. A new provider claims once the server has heard which images
it has (after 10 seconds without an answer it takes runs anyway): they may be on another
engine than the last one's. A director's run uses the default image, because it works
for no single workspace. A repository can't be removed while the image is built
from it. When the person who saved a Dockerfile loses access to its repository,
builds fail and say that another admin has to save it again.

### Repositories that are ready in the image

A new session's clone starts from what the image has at `/opt/apex-workspace/<repository>`,
with its packages and build output, so agents build only what changed since. The Dockerfile
makes it, and a schedule keeps it fresh:

```dockerfile
FROM debian:trixie
RUN apt-get update && apt-get install -y git ca-certificates g++ cmake ninja-build
COPY . /workspace/engine
RUN cd /workspace/engine && cmake -B build -G Ninja && cmake --build build \
 && mkdir -p /opt/apex-workspace && mv /workspace/engine /opt/apex-workspace/engine
```

There is no setting: the folder is the whole agreement. ApexBuild's article `apex-images`
(`apps/server/knowledge/`) tells agents how to write such a Dockerfile and how to work with
the clone.

- **Built where sessions work, then moved.** CMake refuses a build folder that was made at
  another path, and ccache finds nothing there once debug information is on. It can't stay in
  `/workspace`: a session's files are mounted over it.
- `COPY` takes the worker's fresh clone of the repository, one commit deep, so a private
  one needs no token. The build has none: `RUN git clone` works for public ones only.
- **Only files come from the image.** The runner (`packages/runner/src/git/prepared.ts`)
  makes a new clone as always, without a checkout, and copies the folder's files into it with
  their times, and its index. Git compares contents once, then writes the files that differ from
  the branch and deletes those that are gone. Nothing else gets a new time, which is what Ninja
  and Make go by. The clone's history, settings and branches are its own, and it may borrow
  from a copy (§5) besides.
- **Output is never committed.** A run's end commits what is new. What the folder has that
  is neither the repository's nor ignored goes into the clone's `.git/info/exclude`.
- **Whatever goes wrong costs only time.** Without `.git` in the folder (a `.dockerignore`
  leaves it out), or when copying fails, it becomes an ordinary clone. The answer of
  `clone_repository` tells the agent which of the two it got, and why.
- Submodules that the image filled stay as plain files, unless they are at another commit now.
  Pointers of Git LFS are checked out again, as the worker's clone doesn't have the files.
  An image that Docker built on Windows has every file executable, which is put right first.
- The check at the end of a build (§3) names in the log what new clones start from, and warns
  of a folder without `.git` and of a repository left in `/workspace`.
- Every new commit on the branch builds the image again, on every worker. Every session
  copies the folder, so its size counts in each.
- Everybody who can start a session in the workspace can read what is in its image,
  also without access to the repository.
- Runs are root with `HOME=/root`, so what tools keep there (`~/.npm`, `~/.cargo`) is used too.
- A clone that is there already is never replaced: the agent's own build is newer.
- `local` has no image, so none of this.

A build runs in the engine's own build containers, not in a sandbox, also when the
sandbox is on. Who may push to the repository decides what is built there.

## 5. Session files

A session's working directory is deleted once the session is idle. What it needs to go
on is on the server: the conversation, the runtime's own transcript (Claude's or Codex's
session), the attachments and the pushed branches. The next run clones again, from the
workspace's image (§4) or a copy (below) where there is one. Kept, these files filled a disk
within a day: a build of a C++ repository is 5 to 8 GB, and every subagent makes its own.

They stay for a while only when a repository of the session may have work that exists
nowhere else, because the push at the end of the run failed or the run was cut off. Agents are
told so in every run: what is worth keeping is pushed or sent.

- One volume per session, mounted at `/workspace`. With the sandbox on, a
  directory in the sandboxes' volume (§6). The two aren't shared: after switching, a
  session starts from its pushed branches.
- **Every copy has a name.** A session that ran in several places has files in each: on
  another worker, in Docker and in Podman (each with and without root), in containers and
  in sandboxes. An item of the report, an action and a claim name the engine and the kind
  of sandbox, and the run keeps both (`runs.engine`, `runs.isolation`). So a copy is
  judged by the last run that worked in it, and work that was never pushed isn't deleted
  because a later run elsewhere was clean. When a worker is removed its runs lose the
  engine: one added with the same name may be another machine, and knows of no clean copy.
- **The provider in use looks after both kinds**, so files of the other kind don't stay
  forever: they are listed, compacted and deleted by the same rules.
  Sandboxes' files need no BoxLite for that: an ordinary helper container, without
  privileges, KVM or network, runs their code on their volume. While a sandbox helper of the
  same process still has that volume (its runs are ending), nobody else touches it. An empty
  one is deleted, and so are the converted images once sandboxes are off.
- Somebody who switches back in time finds the older files of that kind again, and the
  next run updates them like any kept ones.
- **What is on an engine that isn't used any more** (Podman was chosen, or `local`) the
  worker looks after itself: a minute after the change, then every hour, it asks the other
  engine. Session files there are in the same report and follow the same rules, so the
  worker's page counts them. Leftover containers, workspace images, converted images and
  old volumes are deleted, as they can be made again. Nothing is pulled for that: without
  ApexBuild's image on that engine, containers' files are only listed and deleted, not measured
  or packed, and sandboxes' files wait. While an engine doesn't answer, nothing there
  changes, and the worker's log says so. Files of sandboxes on the other engine also wait while
  sandboxes are in use on this one.
- The report also says how much space is free where the files are (`freeBytes`).
- **The server decides, the worker carries out.** The worker lists what it keeps
  (`SessionDataReport`); the server compares that with its database and answers with
  actions. There is nothing to queue or acknowledge: what wasn't done is in the
  next report.

| The session | Its files |
| --- | --- |
| was deleted, or never existed here | are deleted |
| is idle, and the last run that worked in these files left them clean (`RunWorkspaceState`) | are deleted at once |
| is archived, or idle for `compactAfterHours` | are compacted |
| is idle for `keepDays` (`subagentKeepDays`) | are deleted |
| any, while the worker is over `maxGb` | longest idle first: compacted, then deleted |

**Clean** is about the session's own repositories, which the runner commits and pushes at the
end of a run: nothing uncommitted, unpushed or stashed in them, on any branch, nor in clones
inside them that they don't ignore. The same goes for what was moved aside for a new clone
(`./name.old`). Whatever is beside them doesn't count and goes with the rest: logs, build
folders, clones and worktrees the agent made for itself. What can't be told counts as work.

So work that was never pushed is deleted in two cases: its session was idle for
`keepDays` (`subagentKeepDays`), or an admin set `maxGb` and nothing else is left to delete.
A run that finds its files gone, or a copy older than the session's last run
(`RunAssignment.filesOutdated`), is told so.

A session isn't idle, and keeps its files, while it has a queued or running run, a waiting
message or subagents whose results are still to come (unless it is archived: they don't wake
it), or while the worker is busy with it. The worker carries actions out one at a time and skips a session that had a run
since it made the report: packing the ones before may have taken hours. Idle counts from the end of the last run. Over `maxGb`, packing is
assumed to free half; what is still missing is freed after the next report. When
the disk has no room for a session's archive, it is deleted instead: packing would
fail each time.

**Compacting** packs the files into one zstd archive and deletes the volume. The
session's next run unpacks it first, which must not count against the time a run has
to start. An archive replaces the files only once it is complete and was read
back; a crash at any point leaves one good copy.

Files and archive are volumes with different names, so what a crash left can be told
apart: beside a complete archive the files don't count, because unpacking may have been
cut off, and beside an incomplete one they do. A run therefore starts only after the
archive is deleted. A damaged archive costs the session its files, not its next run.

**The next run** in files that are kept brings the session's clones up to date
and never drops what exists only there: uncommitted changes, unpushed commits and
a merge in progress stay, and the agent is told. What is no usable clone any
more is moved aside (`./name.old`) and cloned again. A new clone gets its name
only when it is complete, so a killed run leaves no half one. Two runs of a session
never overlap: the worker starts the next once the last one's sandbox is gone.

Git settings that could run code, which an agent left in a clone, keep the runner out of it:
the clone stays as it is, the agent is told which setting to remove, and until then nothing
there is updated or pushed. `core.hooksPath` isn't one of them, as every repository with husky
has it: the runner's git commands replace it with an empty folder of their own.

Nothing is packed or deleted while a run holds it; a run that starts stops the packing. An agent wrote these files, so
only a helper container touches them, never the worker's own process.

### Copies of repositories

Every new session, and every subagent, clones its repositories anew. With "Keep copies of
repositories" (`repositoryCopies`, off by default) a worker keeps one bare clone of each,
with everything in it, and new clones borrow from that: `git clone --reference` writes the
path of the copy's objects into the clone (`objects/info/alternates`), and git downloads
only what the copy lacks. Measured with vite: 0.1 MB instead of 26, a second instead of
five, and 0.7 MB of `.git` instead of 29. It also has old versions of files at hand, which
a clone of ours leaves out, and which the agent's shell can't fetch from a private
repository: `git blame` and `git log -p` work.

Not a worktree: that needs a repository all sessions can write to. When that was tried, a
hook that one session planted there ran in another, and it could read the other's
unpushed commits and delete its branch.

- **Read-only, and only for who may read it.** A copy holds all of a repository. The
  server names in each claim the repositories that sessions of the workspace worked on
  in the last 30 days and that the run's person has access to, and the run gets those
  copies and no others. A container has each as a volume of its own
  (`…-repository-<id>`), at `/opt/apex-repositories/<id>`. Sandboxes have theirs in one
  volume (§6).
- **Nothing waits for them.** When a run is claimed, the worker makes or updates its copies
  beside it, one at a time and each at most every 5 minutes. The run uses what is there,
  and clones as usual without a copy. So the first run after turning it on, and the
  first of a new repository, downloads both.
- **Who writes them** is a short container of ApexBuild's image without privileges and
  without any session's files. It gets a token to read that one repository, of the run's person, on
  stdin. The copy doesn't have it.
- **An object that was in a copy is never dropped**, also when its branch was rewritten or
  deleted: a clone may need it. So there is no `git gc` in it, only putting small packs together
  with all that is in them (`repack --geometric`).
- **A clone is broken without its copy.** The runner reports from which copies the
  directory's clones borrow (`RunWorkspaceState.copies`). The worker reports its copies with the
  session files, and the server answers with those to delete: nobody worked on the
  repository for 30 days, it was removed, or the setting is off, **and** no session's files
  on the worker borrow from it. When that isn't known of one (its run is still going, or
  ended without saying), all stay. When the setting is off, sessions that borrow still get their copies.
- **A kind or an engine that isn't in use any more** gets no new clones, so its copies go with the
  last session's files there.
- **The runner checks a copy** before git may borrow from it. With a damaged one, whose branches
  point to objects it lacks, git calls itself without end: 2,400 processes after five
  seconds. Then the run clones without it, a clone that borrows from it is moved aside
  (`./name.old`), and the next update replaces the copy. `checkClone` allows borrowing from
  exactly the repository's own copy, and from nowhere else.
- `maxGb` doesn't count them; the worker's page shows what they take.

The `local` runtime has none: its agents have no place that they can read and not write.

## 6. Sandboxes (`packages/provider-boxlite`)

[BoxLite](https://github.com/boxlite-ai/boxlite) (Apache-2.0, pinned to 0.18.0)
boots an OCI image in a micro-VM with its own kernel. How the package is built is
in its [README](../packages/provider-boxlite/README.md).

- **One helper container per worker**, from ApexBuild's image, runs BoxLite with
  all its boxes. The worker starts it through the engine when the sandbox is turned
  on, so its own deployment never changes. BoxLite in a container needs
  `--privileged` and `/dev/kvm`; only this helper gets them, and agents are in the
  VMs inside it, not in the helper. It has §3's labels, with the role `sandbox-helper`.
- **The rest is §3's**: the images (pulled, built and checked by the engine), the
  runtime volume and the relay. The helper has the relay's Unix socket and the runtime
  volume mounted read-only and passes both on. The same relay filter runs once more in
  the helper, on the loopback that boxes reach. A worker needs no other way in for
  sandboxes than for containers, in a container, on Linux or with Docker Desktop.
- The helper is long-lived because BoxLite allows one process per home directory,
  and that holds the converted images: a run starts from a copy-on-write layer.
  Providers of one worker share it, so changed settings don't end runs. The last
  one to close removes it. A worker that starts always replaces what it finds.
- The worker talks to it with `exec` and standard input and output. It has no port.
  A run lasts as long as its request, so a worker that dies takes its boxes with it.
  A helper without a sign of life from a worker for 30 s ends its boxes and itself, also
  when a box doesn't stop.
  When the helper crashes its boxes end, and the worker starts a new one.
- **A box gets two directories, never more**: `/workspace`, and `/opt/apex` with all it only
  reads (the runtime, two scripts, its copies of repositories), which the helper puts together for each box
  with read-only bind mounts (`host/shared.ts`). Each is a device of the VM, and on x86 a third
  one finds no interrupt line: the VM doesn't start. An image is tried out with as many
  as a run has.
- The copies of repositories (§5) are in a third volume, `…-sandbox-repositories`. The helper has it
  read-only; short containers without privileges write to it.
- It has two volumes of its own: `…-sandbox-home` with BoxLite's home and the images, which can be
  made again, and `…-sandbox-files` with the sessions' directories, which the container
  provider can look after without the first (§5). In a process one helper alone has them
  at a time; starting it isn't cut short, giving up removes it afterwards.
- An image built or pulled by the engine reaches BoxLite as an OCI layout
  (`rootfsPath`), the output of the engine's `save`. It is known by the engine's
  id of it, copied and converted once, and then booted once to see that Node runs
  in it. The first start of a worker's sandbox takes minutes because of this.
- Isolation is `vm`. BoxLite's jail and system call filter are on: who breaks
  out of a VM is in a user namespace of its own, not root in the privileged helper.
  The price is that a box's files belong to root alone. `chown` to another user is
  expected to fail in `/workspace`, but not elsewhere in the box.
- Model credentials, proxy settings and extra certificates (`NODE_EXTRA_CA_CERTS`) reach a
  box as they reach a container. A proxy in a private network can't be reached (below); the
  worker's log then says so.
- A run's credentials and its token go in on standard input: never in an argument, an
  environment, a file or a log, of the helper or of BoxLite.
- A box has whole or partial CPUs, its memory (nothing is swapped or shared) and a
  disk that grows to 64 GB. `/tmp` is in its memory; `TMPDIR` isn't.
- **Open files.** For each file in the box's cache the VM's process on the machine keeps one open,
  so its limit is how many files a box can use, whatever `ulimit` says in the box. It is a
  million, or what a rootless engine has. With 65,536 a project with its packages and a
  build failed with "Too many open files".
- **Network.** A sandbox reaches the public internet over IPv4 and the relay, and
  nothing else: not the host, also not by its public address (unless the machine doesn't
  know that itself, behind NAT: then a sandbox reaches what everybody on the internet does), nor private,
  link-local, carrier-grade NAT or metadata addresses, nor other boxes. The rules are on
  addresses. Names are looked up by the helper, so a resolver in a private network
  works, and a box can learn internal names it can't reach. A proxy in a private
  network doesn't work for sandboxes.
- It needs KVM: Linux with virtualization, or Docker Desktop on WSL with nested
  virtualization. On a Mac there is none in Docker's VM, and the capability says so.

## 7. Deployment

For a person with a server: [deploy.md](deploy.md). One container and one volume, as
before, plus the engine's socket:

```sh
docker run -d --name apexbuild --stop-timeout 60 -p 127.0.0.1:3000:3000 \
  -v apexbuild:/data -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/daethalus/apexbuild
```

- **The socket.** Whoever has it is root on the machine. The server and the worker have
  it, agents never do. To keep it away from the server, turn its built-in worker off
  in the app and add an external one.
- **Nobody sets the socket's group.** It has another number on each machine, so the
  image starts as root with `deploy/as-node.sh`, which looks at the mounted socket and goes
  on as `node` with that group. Of root's capabilities that takes `SETUID` and `SETGID`,
  the only two `compose.yaml` gives back; the server has none, and can't gain any. It never changes a
  file, so `/data` has to be `node`'s, as a new volume is. With a rootless engine, Podman and
  Docker Desktop the group is 0. Started with `--user`, the image changes nothing, needs no
  capability, and that user needs the socket's group itself (`--group-add`).
- `docker exec` comes in as root without rights to `/data`. `backup.sh` and
  `install-id.sh` go on as `node` by themselves; other commands do with `sh /app/as-node.sh …`.
- An external worker is the same image with `worker`, the socket, and its two variables.
- **What is in the image**, about 1.6 GB, 630 MB to download: the agent runtimes (680 MB),
  Debian with Node (240 MB), the compiler (270 MB), the other tools (190 MB), BoxLite (120 MB), Docker's client
  with buildx (90 MB), and ApexBuild itself (55 MB). The client is Debian's 26.1, which the
  engines of today accept (API 1.45; Docker 29 takes 1.40 and newer).
- **Its version** is `apps/server`'s; its build is its commit (architecture.md §5.10). A worker that isn't in a container asks the registry for
  the tag of its own version, so the workflow "Image" publishes the version, `latest` and
  the commit's tag as one image, from the default branch alone, and only after all tests and after testing it on
  both processors (`scripts/test-image.mjs`), which includes a worker that updates itself.
- **The desktop app** uses the computer's Docker or Podman and pulls ApexBuild's image the first
  time containers are turned on. It passes on what the user's shell says about the engine (architecture.md §7).
  BoxLite's native part is only in the image.

## 8. What was tried

On 2026-12-28 `tests/real.test.ts` of both packages ran on Docker 26.1, Podman 5.4 and real micro-VMs
(WSL's kernel, in a container with engines of its own). All passed but one thing: a run
that uses up its box's memory is reported as killed, without saying that memory was
the reason. Before a box had only two directories (§6), none with a session started there.
Not tried there: a GPU, and copies of repositories over Podman's own network (it had none there).

Scheduled rebuilds and repositories that are ready in the image (§4) came after that. On an
engine they were only tried with the fake one: their tests in `tests/real.test.ts` haven't run
yet. The runner's part was tried with real git, CMake and Ninja: of 41 C++ files, after a commit
that changed one, added one and deleted one, two were compiled, in 0.5 seconds of CPU time instead of 19.

Other tests use a fake engine;
`packages/provider-boxlite/tests/connected.test.ts` has both providers on one, in every
order. Against real ones there is `tests/real.test.ts` in both packages. The GitHub Actions
workflow "Runtimes", started by hand, runs them with Docker, Podman, Podman's Docker
socket and real micro-VMs, with the worker on the machine and in a container. It
doesn't cover a GPU, SELinux, Docker Desktop or arm64.
