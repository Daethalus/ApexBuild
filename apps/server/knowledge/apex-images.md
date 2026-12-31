---
title: Workspace images: a Dockerfile with the project cloned and built ahead
summary: How new sessions start from a repository that the workspace's image already cloned, installed and built (/opt/apex-workspace), how agents use such a clone without building from scratch, and how to write, check and fix the Dockerfile for it. C++ and Node examples.
---

Without preparation every new session clones the repository, installs its packages
and builds it from the start. A workspace's image can do that ahead, once for all
sessions:

1. A **Dockerfile** in one of the workspace's repositories puts the built project in
   `/opt/apex-workspace/<repository>`.
2. When `clone_repository` makes a **new** clone of that repository, it copies this
   folder to `/workspace/<repository>`, with its build output and the times of its files.
3. Git then fetches the newest commits and writes **only the files that changed** since
   the image was made. A build that goes by file times or hashes (Ninja, Make, Cargo,
   MSBuild, tsc, Gradle) makes only what those files affect.

There is no setting for it: the folder is the whole agreement. It works in containers
and sandboxes, not for agents that run directly on the worker's computer.

## Using a prepared clone

The answer of `clone_repository` says when a clone started from the image: "It
started from the folder that this workspace's image has ready for it, made at commit
…". Then:

- **Clone with `clone_repository`.** A `git clone` in the shell doesn't use the folder.
- **Build right away, with the image's commands.** Read the Dockerfile for the build
  folder, the generator, the build type and the options. Other options mean a new build.
- **Don't start over.** No `rm -rf build`, no `git clean -fdx`, no `cmake --fresh`, no
  second build folder. Use `npm install`, not `npm ci`, which deletes `node_modules` first.
- **What the image made stays out of your commits**, also when no `.gitignore` names
  it: it is listed in `.git/info/exclude`. To commit a file with such a name, use
  `git add -f`.
- The folder is of the image's branch. On another branch git writes more files, and
  more is built. That is still less than everything.
- A submodule that the image filled is there as plain files. When it moved to another
  commit since, its folder is empty, and the answer names it.
- Subagents have a working directory of their own. Each one's clone starts from the
  image too, so don't tell them to build from scratch.

A session that already has its clone keeps it, with what was built there. A new
image changes nothing in it.

If everything compiles again, see "When it doesn't work" below before you wait for it.

## Writing the Dockerfile

The rules, each with its reason:

| Rule | Why |
| --- | --- |
| Build in `/workspace/<repository>`, then move the folder to `/opt/apex-workspace/<repository>`. | Sessions work in `/workspace/<repository>`. CMake, ccache, Python's venv and others save absolute paths, and refuse or ignore a build from another place. |
| Don't leave it in `/workspace`. | The session's own files are mounted over it, so nobody sees it there. |
| `<repository>` is the repository's name in this workspace, exactly. | `clone_repository` looks for that name. |
| Keep `.git` in the folder. | Git needs it to tell which files changed. Look into `.dockerignore`: if it has `.git`, take that line out. |
| Build and move in the same `RUN`. | Otherwise the image holds the build output twice. |
| Use a Linux with glibc (Debian, Ubuntu, Fedora) and install `git`. | The agents don't run on Alpine. |
| Install what agents need too: compiler, debugger, test tools, `curl`, `python3`, `ripgrep`. | It replaces the default image, it doesn't add to it. |
| No tokens or passwords in it. | Whoever can start a session can read the image. |

### C++ with CMake

For a repository named `engine`:

```dockerfile
FROM debian:trixie
RUN apt-get update && apt-get install -y \
    git ca-certificates curl python3 ripgrep g++ gdb cmake ninja-build ccache
ENV CMAKE_C_COMPILER_LAUNCHER=ccache CMAKE_CXX_COMPILER_LAUNCHER=ccache

COPY . /workspace/engine
RUN --mount=type=cache,target=/root/.cache/ccache \
    cd /workspace/engine \
 && cmake -B build -G Ninja -DCMAKE_BUILD_TYPE=RelWithDebInfo \
 && cmake --build build \
 && mkdir -p /opt/apex-workspace \
 && mv /workspace/engine /opt/apex-workspace/engine
```

In a session, this is then all an agent has to run:

```sh
cmake --build build
```

The cache mount belongs to the image's builds, not to sessions: the image is built again
for every new commit, and ccache makes that compile only what changed. Leave ccache
out if the project builds in a few minutes.

### Node

For a repository named `web`:

```dockerfile
FROM node:24
COPY . /workspace/web
RUN cd /workspace/web \
 && npm ci \
 && npm run build \
 && mkdir -p /opt/apex-workspace \
 && mv /workspace/web /opt/apex-workspace/web
```

### Other languages

The same steps with the project's own commands: `cargo build`, `pip install` in a venv in
the folder, `./gradlew assemble`. Runs are root with `HOME=/root`, so what tools keep there
is in sessions too: `~/.cargo`, `~/.m2`, `~/.gradle`, `~/.cache/go-build`, `~/.cache/pip`. A
`--mount=type=cache` on such a folder keeps it out of the image.

### More repositories, submodules, Git LFS

- `COPY .` has the repository with the Dockerfile, one commit deep. It needs no token, also
  when the repository is private.
- The build has no git credentials. `RUN git clone --depth=1 https://…` works for public
  repositories only. Clone into `/workspace/<repository>` and move that folder too.
  Docker remembers such a step, so it gets new commits only when a step before it changed, or
  with a scheduled rebuild.
- Submodules aren't in the clone. Public ones: `RUN cd /workspace/engine && git submodule
  update --init --depth=1`, before the build.
- Files of Git LFS are only small pointers during the build. For sessions to get the real
  ones, install `git-lfs` in the image and run `git lfs install --system`.

## Turning it on

You can write, commit and push the Dockerfile. Only a workspace admin can choose it,
so tell the user what to enter in **Workspace → Image**:

- What agents start from: **Dockerfile**, and the **Repository** that has it.
- **Dockerfile**: its path, for example `Dockerfile` or `docker/agents.Dockerfile`. A project
  that has a Dockerfile for its own use needs another one for agents.
- **Folder**: `.`, the whole repository. A subfolder has no `.git`.
- **Branch**: empty for the default branch. The Dockerfile has to be on that branch, so
  it must be merged first.
- **Rebuild on a schedule**, optional: for example every night.

What is built when:

- Workers look for a new commit on the branch every 10 minutes and build the image
  again, on Docker's cache.
- A scheduled rebuild starts from scratch, with the newest base image and packages.
- Sessions use the image before it meanwhile, also when a build fails.

A session is quick even when the image is some commits behind: git brings the difference.

Write the build commands into the repository's `AGENTS.md`, `CLAUDE.md` or an article of this
workspace too, so that every agent uses the folder and options of the image.

## Checking it

1. **Before you push:** run the same commands in your clone. If a second `cmake --build
   build` says "no work to do", the project builds incrementally. That is all a session can
   check: **it can't build the image itself.** The sandbox refuses the mounts that
   `docker build` needs, so don't install or start Docker, Podman or Buildah, and don't
   imitate the build in an unpacked root filesystem. Push the Dockerfile instead: a worker
   builds it once the workspace uses it (see "Turning it on"). If you were asked to "build
   the image", this is how: say so, and tell the user what to enter.
2. **After the image was built:** its log (Workspace → Image, on the worker's row) says one of
   these near its end. You can't read it, so ask the user for it:
   - `New clones of engine start from /opt/apex-workspace/engine.`
   - `Warning: /opt/apex-workspace/engine has no .git, so no clone starts from it.`
   - `Warning: sessions don't see /workspace/engine, as their own files are there.`
3. **In a new session:** the answer of `clone_repository` names the commit, and the first
   build is short.

## When it doesn't work

| What you see | What to do |
| --- | --- |
| The answer of `clone_repository` doesn't mention the image. | Look with `ls /opt/apex-workspace`. If it isn't there, this run's image was made without it, or agents run without an image. If it is, compare the folder's name with the repository's. |
| "… has a folder ready for it, which couldn't be used: it has no .git" | Take `.git` out of `.dockerignore`, and set **Folder** to `.`. The clone works, without build output. |
| "… couldn't be used: copying it failed" | Mostly a full disk. Tell the user. |
| CMake: "The current CMakeCache.txt directory … is different" | It was built in another folder than `/workspace/<repository>`. Fix the Dockerfile. |
| Everything compiles again. | Other options or another build type than the image's, a changed header or `CMakeLists.txt` that everything depends on, or a version number, commit or time that the build writes into every file. `ninja -d explain` and `make --debug=b` name the reason. |
| Tests or tools are missing. | The Dockerfile has to install them: the default image's aren't there. |
| The image's build takes very long, for every commit. | Use a cache mount as above, or let the setting follow a branch that changes less often. |

Each session copies the folder, so its size counts for every session, on the worker's disk
and in the time a clone takes. Delete in the same `RUN` what no agent needs: archives,
installers, second build types.
