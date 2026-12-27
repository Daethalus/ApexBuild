# Run ApexBuild online

For one person with a server and a domain. You need:

- a Linux server with [Docker](https://docs.docker.com/engine/install/) and its
  Compose plugin, about 2 GB of memory (each run takes a few hundred MB, plus what
  its commands use) and 5 GB of disk;
- a domain whose DNS points at the server, and ports 80 and 443 open.

ApexBuild is one container and one volume. Agents get a container of their own,
from the same image, so that they can use a shell without being near your
database and keys.

## 1. Start it

Put [`compose.yaml`](../compose.yaml) in a folder on the server, say `apexbuild`.
Next to it, make two files:

`.env`, with your address:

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

## 2. Create your account

Open your address **right away**: whoever registers first becomes the admin.
Registration then closes. Invite others under Server settings → Registration.

## 3. Let agents use a shell

Until you do this, agents run next to your database, so they are restricted: in
Docker, Claude and Pi can only work with files, and Codex doesn't run at all.

1. In Server settings → Workers, add a worker, for example `worker`. The page shows
   a command with its token (`apexw_…`). You only need the token.
2. Add two lines to `.env`:

   ```sh
   APEX_WORKER_TOKEN=apexw_…
   COMPOSE_PROFILES=worker
   ```

3. Run `docker compose up -d` again. The Workers page shows the worker as online.

**Who can see what.** A run can't reach the server's database, its keys or the
host. But all runs share the worker container and its user, so an agent could read
the files of other runs there and the worker's token, and with that token receive
other people's runs with their model keys and git tokens. Agents can also reach
the internet and your server's network. So give accounts only to people you trust
with each other's keys.

### A worker on another machine

It needs Docker and nothing else; no port has to be open. Add a worker as above and
use its own token:

```sh
docker run -d --name apexbuild-worker --restart unless-stopped --stop-timeout 60 \
  --cap-drop ALL --security-opt no-new-privileges \
  -e APEX_SERVER_URL=https://apex.example.com \
  -e APEX_WORKER_TOKEN=apexw_… \
  -e APEX_LOCAL_SANDBOXED=true \
  ghcr.io/daethalus/apexbuild worker
```

`APEX_LOCAL_SANDBOXED=true` means "this container is the sandbox". Set it only
where the container holds nothing you want to keep from agents: mount nothing into it.

### More tools for agents

The image has git, curl, jq, Node with npm, Python and the usual command line tools.
Agents aren't root and can't install system packages. To add some, make a file
`Dockerfile.worker` next to `compose.yaml`:

```dockerfile
FROM ghcr.io/daethalus/apexbuild:latest
USER root
RUN apt-get update && apt-get install -y --no-install-recommends build-essential && rm -rf /var/lib/apt/lists/*
USER node
```

and in `compose.override.yaml`, under `services:`:

```yaml
  worker:
    image: apexbuild-worker
    build:
      context: .
      dockerfile: Dockerfile.worker
```

Then `docker compose up -d --build worker`, again after each update.

## Back up

While it runs:

```sh
docker compose exec -T server sh /app/backup.sh > apexbuild.tar
```

The file holds the database, the uploaded files and `secrets.key`, which decrypts
the saved tokens and model keys. Keep it as safe as a password. Don't
copy `apex.db` by hand instead: the latest changes are in a second file.

Restore, which **replaces everything** in the volume:

```sh
docker compose down
docker compose run --rm -T --no-deps --entrypoint sh server \
  -c 'find /data -mindepth 1 -delete; tar -x -C /data' < apexbuild.tar
docker compose up -d
```

## Update

Back up first. Then:

```sh
docker compose pull
docker compose up -d
```

Until ApexBuild's first release, a new version may not be able to use the database of
an older one. The server then doesn't start, changes nothing and says so in
`docker compose logs server`. Either go back to the version you had, or start again
with an empty volume: `docker compose down -v` deletes **everything**.
A backup can only be restored to the version that made it.

Runs on the server itself end with a message; runs in a worker get 25 seconds to finish.
Restarting only the server doesn't stop a worker's runs.

## Without Compose

To try it on your own computer, at <http://localhost:3000>:

```sh
docker run -d --name apexbuild --restart unless-stopped --stop-timeout 60 \
  -p 127.0.0.1:3000:3000 -v apexbuild:/data ghcr.io/daethalus/apexbuild
```

## Build the image yourself

In a checkout of this repository, instead of downloading it:

```sh
docker compose build
```

5 GB of memory is enough for it. Afterwards run
`docker compose up -d` there, with `.env` and `compose.override.yaml` in the checkout.
To publish it on GitHub, start the workflow "Image" by hand under Actions. The package is
private at first; either make it public or run `docker login ghcr.io` on the server.

## If something is wrong

Look first at `docker compose ps` and `docker compose logs server` (or `worker`, `caddy`).

| What you see | Why, and what to do |
| --- | --- |
| Signed out again right after signing in | `APEX_PUBLIC_URL` is https but you opened it over http. Use the https address. |
| "can't write to its data folder /data" | You use a folder instead of a volume and it, or a file in it, belongs to root: `sudo chown -R 1000:1000 <folder>`. |
| "Another ApexBuild server is already using /data" | Two servers share a volume. Stop one. |
| The worker "refused APEX_WORKER_TOKEN" | The token is wrong or the worker was removed. Add a new one. |
| Runs stay queued | The worker isn't running. `docker compose ps` must list it; is `COMPOSE_PROFILES=worker` in `.env`? |
| Claude says it can't start a command, or Codex refuses to run | Step 3 isn't done, or a worker lacks `APEX_LOCAL_SANDBOXED=true`. |
| Replies appear only at the end | A different proxy is buffering. Switch that off for `text/event-stream` (nginx: `proxy_buffering off;`, not tried) and raise its read timeout. |
| No certificate | DNS doesn't point here yet, or port 80 or 443 is closed. See `docker compose logs caddy`. |

## Why agents need their own container

Next to the database, agents are guarded by the runtimes' own sandboxes, and
those need Linux user namespaces. Tried on Ubuntu 24.04 with Docker 29:

| Setup | Claude | Codex |
| --- | --- | --- |
| Server alone, default Docker | files only; every command fails | refuses |
| Server alone, with the options below | shell | shell |
| **Worker container, default Docker** | full shell | full shell |

The second row takes all of this: `--security-opt seccomp=unconfined`,
`--security-opt apparmor=unconfined`, `--security-opt systempaths=unconfined`, and
an AppArmor profile for `bwrap` on an Ubuntu host
([how](architecture.md#10-guarded-mode)). On an Ubuntu host without that profile not even `--privileged` helps. It
removes the filter on dangerous system calls, the rules against mounting and
touching the kernel's settings, and the masks over parts of `/proc` and `/sys`, for the
container that holds your database and keys. We don't recommend it.
