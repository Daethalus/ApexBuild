# ApexBuild

A workspace where people run and manage AI coding agents: chat with them, give them
tasks and repositories, and follow what they do. It is one program with everything in
it (web app, API, database, agents), as a desktop app or as a server for a team.

## Use the desktop app

Everything stays on your computer, and no server is needed. There are no
published installers yet: build one with
[apps/desktop](apps/desktop/README.md). The app can also connect to an online server.

## Run it online

One container and one volume. With Docker, on your own computer:

```sh
docker run -d --name apexbuild --stop-timeout 60 \
  -p 127.0.0.1:3000:3000 -v apexbuild:/data ghcr.io/daethalus/apexbuild
```

Open <http://localhost:3000> and register: the first account is the admin.

For a server with a domain, https and agents that can use a shell, follow
[docs/deploy.md](docs/deploy.md). If the image can't be downloaded, run
`docker compose build` in this repository first.

## Develop

Node 24 or newer.

```sh
npm install
npm run dev           # the server and the web app
npm run dev:desktop   # the desktop app
npm run typecheck
npm test              # one package: npm test -w @apex/worker
```

[How it is built, and the contracts between its parts](docs/architecture.md).
