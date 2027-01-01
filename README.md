# ApexBuild

A workspace where people run and manage AI coding agents: chat with them, give them
tasks and repositories, and follow what they do. It is one program with everything in
it (web app, API, database, agents), as a desktop app or as a server for a team.

Agents work in Docker or Podman containers, each with full access inside its own; a
switch in the app gives them small virtual machines or the machine's GPU instead. More
places to run them come as plugins: [the goals](docs/runtimes.md#1-goals).

## Use the desktop app

Everything stays on your computer, and no server is needed. With Docker or Podman
installed, agents can work in containers there too. Take the installer for your system from
[the latest release](https://github.com/Daethalus/ApexBuild/releases/latest), which also says how to
open it, or build one with [apps/desktop](apps/desktop/README.md#installers). The app can also
connect to an online server.

## Use it on a phone

A phone can use the ApexBuild on your computer. In the desktop app, open Settings → This
computer → Other devices, allow them to connect, and choose Tailscale or your local network.
Then open the address shown there on the phone, in its browser or the Android app, and enter
the code from "Pair a device". [More about it](apps/desktop/README.md#from-other-devices).

The Android app is a client for that, and for an online server. Build it with
[apps/android](apps/android/README.md).

## Run it online

One container and one volume. With Docker, on your own computer:

```sh
docker run -d --name apexbuild --stop-timeout 60 \
  -p 127.0.0.1:3000:3000 -v apexbuild:/data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/daethalus/apexbuild
```

Open <http://localhost:3000> and register: the first account is the admin.

The last `-v` lets it start the agents' containers, and
[makes it as powerful as root](docs/deploy.md#what-the-engines-socket-means) on that machine.
For a server with a domain and https, follow [docs/deploy.md](docs/deploy.md). If the image
can't be downloaded, run `docker compose up -d --build` in this repository instead.

## Develop

Node 24 or newer.

```sh
npm install
npm run dev           # the server and the web app
npm run dev:desktop   # the desktop app
npm run typecheck
npm test              # one package: npm test -w @apex/worker
npm run image         # ApexBuild's image, for agents in containers
```

To let agents work on ApexBuild itself, choose `deploy/agents.Dockerfile` under Workspace →
Image: it has what the commands above, the browser tests and the desktop app need.

[How it is built, and the contracts between its parts](docs/architecture.md).
[Where agents run](docs/runtimes.md).
