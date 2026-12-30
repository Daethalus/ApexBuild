# Run ApexBuild online

For one person with a server. You need:

- a Linux server with [Docker](https://docs.docker.com/engine/install/) and its
  Compose plugin ([Podman](#podman) works too), about 2 GB of memory and what the agents'
  commands use on top, and 10 GB of disk and what their files take;
- for more than a try on your own computer: a domain whose DNS points at the
  server, and ports 80 and 443 open.

ApexBuild is one container and one volume. It starts a container of its own for
each agent, so agents work with full access inside it, away from your database.

## 1. Start it

To try it on your own computer, at <http://localhost:3000>:

```sh
docker run -d --name apexbuild --restart unless-stopped --stop-timeout 60 \
  -p 127.0.0.1:3000:3000 -v apexbuild:/data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/daethalus/apexbuild
```

On a server, put [`compose.yaml`](../compose.yaml) in a folder, say `apexbuild`.
Next to it, make two files. `.env`, with your address:

```sh
APEX_PUBLIC_URL=https://apex.example.com
```

`compose.override.yaml`, for https. Caddy gets the certificate by itself:

```yaml
services:
  caddy:
    image: caddy:2
    restart: unless-stopped
    command: caddy reverse-proxy --from ${APEX_PUBLIC_URL} --to server:3000
    ports: ["80:80", "443:443"]
    volumes: ["caddy:/data"]
volumes:
  caddy:
```

Then, in that folder:

```sh
docker compose up -d
```

If the image can't be downloaded, see [Build the image yourself](#build-the-image-yourself).
The commands below are for Compose. Started with `docker run`, write
`docker exec apexbuild` instead of `docker compose exec server`.

## 2. Create your account

Open your address **right away**: whoever registers first becomes the admin.
Registration then closes. Invite others under Server settings → Registration.

That is all: agents work in containers from the first message on. How many at once,
their CPUs and memory, and everything below that says "in the app" is under Server
settings → Workers → Built-in worker.

## What the engine's socket means

`compose.yaml` gives ApexBuild Docker's socket, `/var/run/docker.sock`. **Whoever can
use it is root on the machine.** ApexBuild needs it to start containers. Agents never
get it. But someone who breaks into the server has the machine, so don't put
other important things on it.

To keep the socket away from the server that faces the internet:

1. Add a [worker on another machine](#a-worker-on-another-machine).
2. In the app, turn off "Take runs" of the built-in worker.
3. Delete the line with `/var/run/docker.sock` from `compose.yaml` and run
   `docker compose up -d`.

**Who can see what.** Agents don't see each other's files, the database or its
keys. They share the machine's kernel, and reach the internet and every network the
machine reaches. The [sandbox](#sandbox) is stronger in both. Who can push to a repository
that a workspace builds its image from decides what is built on your machine.
A worker sees the keys of all runs it takes.

## A worker on another machine

It needs Docker or Podman and nothing else; no port has to be open. In Server settings →
Workers, add a worker. The page shows this command with its token, once:

```sh
docker run -d --name apexbuild-worker --restart unless-stopped --stop-timeout 60 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e APEX_SERVER_URL=https://apex.example.com \
  -e APEX_WORKER_TOKEN=apexw_… \
  ghcr.io/daethalus/apexbuild worker
```

Its settings are in the app too, each worker's on its own.

## A workspace's own image

Agents start with git, Node, Python, a compiler and the usual command line tools, as
root in their container, so they can install more. What every run needs is better in
an image: Workspace → Image takes one from a registry, or a Dockerfile
in one of the workspace's repositories, which ApexBuild builds again after each commit.
It has to be Linux with glibc (Debian, Ubuntu, Fedora; not Alpine) and have git.

**Private registries.** Sign in once. The volume keeps the sign-in, which isn't
encrypted. In `compose.override.yaml`:

```yaml
services:
  server:
    volumes: ["docker:/home/node/.docker"]
volumes:
  docker:
```

```sh
docker compose up -d
docker compose exec server sh /app/as-node.sh docker login registry.example.com
```

For another worker, add `-v apexbuild-login:/home/node/.docker` to its command, then
`docker exec -it apexbuild-worker sh /app/as-node.sh docker login …`. If you mount a `config.json`
you have instead, user 1000 must be able to read it, and it must hold the sign-in
itself: programs it may name (`credsStore`) aren't in the container.

## Sandbox

Gives every run a small virtual machine instead of a container. Agents then have
a kernel of their own, and reach the public internet but no private network, nor the
machine itself. The machine needs `/dev/kvm`:

```sh
ls -l /dev/kvm
```

If it isn't there, turn on virtualization in the firmware, or nested virtualization
at your provider when the server is a virtual machine itself. Then turn on "Sandbox"
in the app. The page says when the machine can't do it. An engine without root needs
`sudo setfacl -m u:$USER:rw /dev/kvm` first, after each restart of the machine: the group
`kvm` isn't enough. The first start takes some
minutes. One helper container with more rights (`--privileged`) runs the virtual machines;
agents are never in it directly. Sandboxes have no GPU, and session files don't move between
containers and sandboxes: after switching, a session goes on from its pushed branches.

## GPU

For NVIDIA GPUs, on the machine itself:

1. Install NVIDIA's driver. `nvidia-smi` must work.
2. Install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).
3. Tell the engine about it, and try it:

   ```sh
   # Docker
   sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker
   docker run --rm --gpus all ubuntu nvidia-smi

   # Podman; the first line again after each update of the driver
   sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml
   sudo podman run --rm --device nvidia.com/gpu=all ubuntu nvidia-smi
   ```

4. Turn on "GPU" in the app. All runs of that worker then get all its GPUs.

## Podman

Podman 4.9 or newer, with its package `catatonit`. Turn on its socket and name it in `.env`:

```sh
sudo systemctl enable --now podman.socket
echo ENGINE_SOCKET=/run/podman/podman.sock >> .env
sudo podman compose up -d
```

`podman compose` needs Docker's Compose plugin or `podman-compose`. With `podman run`, use
`-v /run/podman/podman.sock:/var/run/docker.sock --security-opt label=disable`.

Without root, the socket is `$XDG_RUNTIME_DIR/podman/podman.sock` after
`systemctl --user enable --now podman.socket`, and `loginctl enable-linger` keeps it
running when you sign out. Then the socket is only worth your user, not root. The same goes for
Docker's rootless mode, with `$XDG_RUNTIME_DIR/docker.sock`.

## Session files

What an agent cloned, installed and built stays for the session's next message, in one
volume per session (Docker keeps them in `/var/lib/docker/volumes`). It is a cache: the chat,
uploaded files and pushed branches are in ApexBuild and in git. Only work that was
never pushed exists there alone.

By default they are packed after a day without a run and deleted after 30 (3 for
subagents). Change that under "Session files" in the app; "At most" limits them all together. To see
what they take: `docker system df -v`.

"Keep copies of repositories", there too, makes new sessions and subagents start sooner and
download much less: the worker keeps one complete copy of each repository that sessions
use, and their clones take what they need from it. It costs the disk space of a full clone per
repository, which "At most" doesn't count. Don't delete the volumes named
`…-repository-…` or `…-sandbox-repositories` by hand: sessions' clones need them. Turn the setting off
instead; then each goes when the last session that needs it is gone.

## Back up

While it runs:

```sh
docker compose exec -T server sh /app/backup.sh > apexbuild.tar
```

The file holds the database, the uploaded files and `secrets.key`, which decrypts
the saved tokens and model keys. Keep it as safe as a password. Don't
copy `apex.db` by hand instead: the latest changes are in a second file. Session
files aren't in it and need no backup. Neither is a registry's sign-in.

Restore, which **replaces everything** in the volume:

```sh
docker compose down
docker compose run --rm -T --no-deps --user node --entrypoint sh server \
  -c 'find /data -mindepth 1 -delete; tar -x -C /data' < apexbuild.tar
docker compose up -d
```

## Update

### From the app

Server settings → Updates says which version the server and its workers are, and updates
them. It needs something that can restart the server with the newest image, because the
server can't do that itself:

1. Run the server from `ghcr.io/daethalus/apexbuild:latest`, without a fixed version.
2. Enter the restart address: a POST to it has to pull the image and start the server again.
   For a service in [Coolify](https://coolify.io) it is
   `https://<your Coolify>/api/v1/services/<its id>/restart?latest=true`. The page shows the id.
   Coolify's API is off at first: turn it on there under Settings → Advanced. The server asks from inside
   its container, where `localhost` is itself; without a domain for Coolify, use an
   address of the machine, such as `http://<its Tailscale address>:8000`.
3. Enter the token for it. In Coolify, create one under Keys & Tokens with the permission `deploy`
   alone.

Then "Update now" works, and "Update automatically" does it each day at the time you choose. Choose
one after your daily backup: before an update, the server copies its database into its own
data directory, which helps to go back but not when the disk breaks.

The workers follow by themselves, one after the other. Each first lets its runs finish, however long
they take, and goes back to its old version if the new one doesn't connect. A worker that
was started before there were updates (a version without `APEX_BUILD`) has to be updated by hand once. On its
machine a stopped container `apexbuild-worker-updater` stays behind, whose log says how the last update went.

**If the server doesn't start after an update**, `docker compose logs server` (in Coolify: Logs)
says why. To go back, run the old version, `ghcr.io/daethalus/apexbuild:sha-…`, whose name is in the name of the
newest file in the data directory's `before-update` folder. If that says that a newer version used the database, stop the server and put
this copy in place of `apex.db`, without `apex.db-wal` and `apex.db-shm`. What happened since the update is lost.

### By hand

Back up first. Then:

```sh
docker compose pull
docker compose up -d
```

Runs on the server itself end with a message. The first start copies the new runner
into a volume, which takes a moment, and deletes the last version's. Workspaces' images stay.
`docker image prune` then removes the old image, and every other one that has no name
any more.

Update other workers at the same time: `docker pull ghcr.io/daethalus/apexbuild`,
`docker stop apexbuild-worker && docker rm apexbuild-worker`, then their command from above with the same
token. Their runs get 25 seconds to finish. Restarting only the server doesn't stop them.

The first start of a new version brings the database up to date, completely or not at
all: if it fails, nothing was changed, the server doesn't start and says why in
`docker compose logs server`. An older version can't open the database afterwards. To go back,
restore the backup you made before, with the version that made it. A backup can be restored
to its own version and to newer ones.

## Uninstall

What ApexBuild makes on the machine is named `apex-…` and labelled with
`build.apex.install`, the id of this installation. One machine may have several.
These commands delete what belongs to this one, session files included. Go on only when the
first line printed an id:

```sh
id=$(docker compose exec -T server sh /app/install-id.sh); echo "$id"
docker compose stop

# Containers
docker ps -aq --filter "label=build.apex.install=$id" | xargs -r docker rm -f
# Workspaces' images: a pulled one has no label, but the name its volumes have
for name in $(docker volume ls -q --filter "label=build.apex.install=$id" | grep -oE '^apex-[0-9a-f]{12}' | sort -u); do
  docker image ls --format '{{.Repository}}:{{.Tag}}' "localhost/$name" | xargs -r docker image rm
done
docker image prune -f --filter "label=build.apex.install=$id"
# Volumes
docker volume ls -q --filter "label=build.apex.install=$id" | xargs -r docker volume rm
```

On another worker's machine, remove `apexbuild-worker` and `apexbuild-worker-updater` first, set `id=…` to the same
id, and go on from "Containers". If the server is gone already, this shows the ids there are:

```sh
docker volume ls --filter label=build.apex.install --format '{{.Label "build.apex.install"}}  {{.Name}}'
```

Last, ApexBuild itself. This deletes the **database and all uploaded files**:

```sh
docker compose down -v
docker image rm ghcr.io/daethalus/apexbuild
```

## Build the image yourself

`ghcr.io/daethalus/apexbuild` may not be published yet: `docker pull` then says "denied",
"not found" or "unauthorized". In a checkout of this repository:

```sh
docker compose build       # for the server; 5 GB of memory is enough
docker compose up -d       # with .env and compose.override.yaml in the checkout
```

A worker in a container uses the image it was started from, so that is all it needs.
A worker that isn't in a container, which is also the desktop app, looks for the
published image of its own version. Give it yours in one of two ways:

```sh
npm run image                                                    # makes apexbuild:dev
docker tag apexbuild:dev ghcr.io/daethalus/apexbuild:0.1.0       # the name it looks for
export APEX_IMAGE=apexbuild:dev                                  # or: tell it another name
```

The app reads `APEX_IMAGE` from your login shell (`~/.zshrc`, `~/.bash_profile`) when it starts.
`APEX_IMAGE` may also name an image in your own registry.

### Publish the image

For the repository's owner:

1. The workflow "Image" runs each night when the default branch has something new, and by hand with Actions →
   Image → Run workflow. It runs all tests, builds the image for both
   processors, tests it, and publishes it under the version in `apps/server/package.json`, `latest`
   and the commit. **Servers that update automatically take each `latest`.**
2. **Once**: a new package is private. Open it on GitHub (your profile or organization →
   Packages → `apexbuild`), then Package settings → Change visibility → Public. Until then only
   machines with `docker login ghcr.io` get it.
3. Check it, signed out: `docker logout ghcr.io && docker pull ghcr.io/daethalus/apexbuild`.

Before each release, raise the version in `apps/server/package.json` and
`apps/desktop/package.json` alike. An app asks for exactly its own version, and a machine that has it
doesn't download it again.

## If something is wrong

Look at Server settings → Workers, which says what a worker lacks, then at
`docker compose ps` and `docker compose logs server`.

| What you see | Why, and what to do |
| --- | --- |
| "Docker is installed, but its service doesn't answer" | The socket isn't in the container. Is the line with `docker.sock` in `compose.yaml`, or `-v` in the command? With Podman, is `podman.socket` on? "Docker" here is the command in the container. |
| "This user may not use Docker" | The container can't open the socket. With SELinux it needs `--security-opt label=disable`. With Docker's `userns-remap`, add `userns_mode: host` (`--userns=host`). With `--user`, that user needs the socket's group. |
| "The group of … may not use it" (log) | Only the socket's owner may use it. Allow its group: `sudo chmod g+rw <socket>`. |
| "This container needs the capabilities SETUID and SETGID" (log) | You dropped all capabilities. Add these two, as `compose.yaml` does. |
| "Couldn't pull ApexBuild's image" | The image isn't public or the machine can't reach it: [Build the image yourself](#build-the-image-yourself). |
| The disk fills up with builds | Docker's build cache isn't ApexBuild's to prune: [limit it](runtimes.md#3-containers-packagesprovider-container). |
| "Couldn't pull …" for a workspace's image | Its name is wrong, or it is private: [sign in](#a-workspaces-own-image). |
| "… is built on musl (Alpine)", "… has no git", "… is too old" | The workspace's image can't run agents. See [what it needs](#a-workspaces-own-image). |
| "Containers can't reach this worker" | A firewall or a security module on the machine is in the way. The text in brackets says where it got stuck. |
| "This machine has no /dev/kvm" | [Sandbox](#sandbox) |
| "Docker can't pass on a GPU", "Podman knows no NVIDIA GPU" | [GPU](#gpu), step 2 and 3 |
| "The NVIDIA driver was updated while the machine was running" | Restart the machine. |
| "Podman can't start containers with an init process" | Install its package `catatonit`. |
| A run stays queued | Its session says why. |
| A run "used more than its … MiB of memory" | Raise "Memory" in the app, or leave it empty for no limit. |
| The worker "refused APEX_WORKER_TOKEN" | The token is wrong or the worker was removed. Add a new one. |
| Signed out again right after signing in | `APEX_PUBLIC_URL` is https but you opened it over http. Use the https address. |
| "can't write to its data folder /data" | You use a folder instead of a volume and it, or a file in it, belongs to root: `sudo chown -R 1000:1000 <folder>`. |
| "Another ApexBuild server is already using /data" | Two servers share a volume. Stop one. |
| Replies appear only at the end | A different proxy is buffering. Switch that off for `text/event-stream` (nginx: `proxy_buffering off;`, not tried) and raise its read timeout. |
| No certificate | DNS doesn't point here yet, or port 80 or 443 is closed. See `docker compose logs caddy`. |

What was tried on real machines, and what wasn't, is in [runtimes.md](runtimes.md#8-what-was-tried).
