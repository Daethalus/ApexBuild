# syntax=docker/dockerfile:1
# ApexBuild's image. It is the server, with `worker` an external worker
# (docs/deploy.md), and what workers make containers from: helpers, the source of
# the runner, and the default image agents work in (docs/runtimes.md §3).
#
# Everything that runs JavaScript only happens on the building machine's own
# platform; only the last stage's packages are installed for the target.
ARG NODE_IMAGE=node:24-trixie-slim

# The manifests alone, so `npm ci` stays cached until they change.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS manifests
WORKDIR /src
COPY . .
RUN find . -type f ! -name package.json ! -name package-lock.json -delete \
  && find . -depth -type d -empty -delete

# The bundles: plain JavaScript, the same for every platform. No install
# scripts: only the desktop app needs one (Electron's download).
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
COPY --from=manifests /src ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build && npm run build -w @apex/provider-boxlite

# The agent runtimes' own files, for the target platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS agents
WORKDIR /src
COPY --from=manifests /src ./
ARG TARGETARCH
RUN npm ci --ignore-scripts --no-audit --no-fund --omit=dev --workspace packages/runner \
  --os=linux --libc=glibc --cpu="$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64)"
COPY apps/desktop/src/main/paths.ts apps/desktop/src/main/
COPY deploy/stage-agents.mjs deploy/
RUN node deploy/stage-agents.mjs "$TARGETARCH" /agents

# BoxLite's addon for the target platform: one file with a kernel in it.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS boxlite
WORKDIR /src
COPY --from=manifests /src ./
ARG TARGETARCH
RUN npm ci --ignore-scripts --no-audit --no-fund --workspace packages/provider-boxlite \
  --os=linux --libc=glibc --cpu="$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64)" \
  && mkdir -p /boxlite/@boxlite-ai \
  && cp -r node_modules/@boxlite-ai/boxlite node_modules/@boxlite-ai/boxlite-linux-* /boxlite/@boxlite-ai/

FROM ${NODE_IMAGE}
# For the worker: docker-cli and docker-buildx. bubblewrap is the jail of
# BoxLite's helper and, with socat, of agents without a container. tini passes
# signals on and ends the orphans that commands leave. The rest is for agents.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bubblewrap build-essential ca-certificates curl docker-buildx docker-cli file git jq less \
    openssh-client pkg-config procps python3 python3-pip python3-venv socat tini unzip xz-utils zip \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node -m 0700 /data /home/node/.docker

# Largest and rarest to change first.
COPY --from=boxlite /boxlite /app/boxlite/node_modules
COPY --from=agents /agents/claude /app/agents/claude
COPY --from=agents /agents/codex /app/agents/codex
COPY --from=agents /agents/pi /app/agents/pi
COPY deploy/as-node.sh deploy/backup.sh deploy/healthcheck.sh deploy/install-id.sh /app/
COPY --from=build /src/packages/provider-boxlite/dist/host /app/boxlite
RUN cp /usr/bin/tini-static /app/boxlite/guest/init
COPY --from=build /src/packages/runner/dist /app/runner
COPY --from=build /src/apps/web/dist /app/web
COPY --from=build /src/apps/server/dist /app/server

# NODE_ENV is left unset on purpose: agents would inherit it and `npm install`
# would then skip a project's dev dependencies.
ENV APEX_DATA_DIR=/data \
    APEX_WEB_DIR=/app/web \
    APEX_RUNNER_ENTRY=/app/runner/index.js \
    APEX_CLAUDE_PATH=/app/agents/claude/claude \
    APEX_CODEX_PATH=/app/agents/codex/bin/codex \
    PI_PACKAGE_DIR=/app/agents/pi

# Which published build this is, for its updates (docs/architecture.md §5.10). Empty
# in an image that somebody builds: nothing is compared then. Last, because they
# are different each time.
ARG APEX_BUILD=
ARG APEX_BUILT_AT=
ENV APEX_BUILD=$APEX_BUILD APEX_BUILT_AT=$APEX_BUILT_AT

# No USER: it starts as root to look at the engine's socket, and as-node.sh goes
# on as `node` before anything of ApexBuild runs.
WORKDIR /home/node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s CMD ["sh", "/app/healthcheck.sh"]
ENTRYPOINT ["sh", "/app/as-node.sh", "tini", "--", "node", "/app/server/index.js"]
