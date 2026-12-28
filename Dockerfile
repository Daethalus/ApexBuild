# syntax=docker/dockerfile:1
# ApexBuild online: one image, two roles (docs/deploy.md).
#
#   docker run -p 3000:3000 -v apexbuild:/data IMAGE     the server
#   docker run -e APEX_SERVER_URL=… -e APEX_WORKER_TOKEN=… IMAGE worker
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

# The three bundles: plain JavaScript, the same for every platform. No install
# scripts: only the desktop app needs one (Electron's download).
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
COPY --from=manifests /src ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build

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

FROM ${NODE_IMAGE}
# bubblewrap and socat are Claude Code's sandbox; the rest is for the agents.
# tini passes signals on and ends the orphans that agents' commands leave.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bubblewrap ca-certificates curl git jq less openssh-client procps python3 socat tini unzip xz-utils zip \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node -m 0700 /data

# Largest and rarest to change first.
COPY --from=agents /agents/claude /app/agents/claude
COPY --from=agents /agents/codex /app/agents/codex
COPY --from=agents /agents/pi /app/agents/pi
COPY deploy/healthcheck.sh deploy/backup.sh /app/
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

USER node
WORKDIR /home/node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s CMD ["sh", "/app/healthcheck.sh"]
ENTRYPOINT ["tini", "--", "node", "/app/server/index.js"]
