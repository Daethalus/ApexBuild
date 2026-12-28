# The image agents work on ApexBuild itself in: what its builds, type checks and
# tests need, up to the desktop app's under a virtual display. Not ApexBuild's
# own image, which is ../Dockerfile. In the app: Settings → Image → Dockerfile,
# with deploy/agents.Dockerfile and the whole repository as its context.
#
# ApexBuild adds the runner and the agent runtimes by itself, and starts every run
# as root with HOME=/root and no engine socket (docs/runtimes.md §3 and §4). So
# there is no USER, ENTRYPOINT or Docker client here.
#
# Of the repository only the npm manifests count: a commit that leaves them alone
# takes the big layers from the cache.
FROM node:24-trixie-slim AS manifests
WORKDIR /src
COPY . .
RUN find . -type f ! -name package.json ! -name package-lock.json -delete \
  && find . -depth -type d -empty -delete

FROM node:24-trixie-slim

# First what ApexBuild's own image offers agents, then bubblewrap and socat for
# guarded mode's tests, then what Electron, its tests and its .deb need.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl file git jq less openssh-client pkg-config procps \
    python3 python3-pip python3-venv ripgrep sqlite3 unzip xz-utils zip \
    bubblewrap socat \
    libasound2t64 libgbm1 libgtk-3-0t64 libnotify4 libnss3 libsecret-1-0 libxss1 libxtst6 xauth xvfb \
  && rm -rf /var/lib/apt/lists/*

# Outside the home directory: tests run with another one.
ENV LANG=C.UTF-8 \
    PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
    NPM_CONFIG_AUDIT=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_UPDATE_NOTIFIER=false

# The downloads of the locked versions: npm's packages, Playwright's Chromium with
# its libraries, and Electron. `npm ci` in a clone then takes them from here. The
# installed packages themselves are of no use: a run's clone is on a volume.
COPY --from=manifests /src /tmp/apexbuild
RUN cd /tmp/apexbuild \
  && npm ci --ignore-scripts \
  && npx --no-install playwright install --with-deps chromium \
  && npx --no-install install-electron \
  && cd / \
  && rm -rf /tmp/* /var/lib/apt/lists/*
