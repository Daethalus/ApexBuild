# ApexBuild desktop app

An Electron shell around the server (`docs/architecture.md` §7).

## Run it from source

Needs Node 24 or newer and git (on Windows: Git for Windows, and a short clone
path such as `C:\src\apexbuild`). In the repository's root:

```sh
npm ci
npm run dev:desktop    # builds runner, web app and server, then opens the app
```

Electron is downloaded on the first start. An app run from source keeps its data
apart from an installed one (`ApexBuild-dev` instead of `ApexBuild`).

## Work on it

In `apps/desktop`:

```sh
npm run dev         # needs the builds; `npm run dev:desktop` in the root makes them
npm run typecheck
npm test            # unit, lifecycle and app tests with a fake server; needs a display
xvfb-run -a npm test                 # on a headless Linux machine
npm run package     # installers in release/, for the platform it runs on
npm run package -- --dir             # unpacked only
npm run test:packaged                # the packaged app with the real server
```

- Development from source files: `APEX_DESKTOP_SERVER_ENTRY=../server/src/index.ts npm run dev`
  (the override is ignored in a packaged app; so is `APEX_DESKTOP_WEB_DIR`).
- `tests/fake-server.mjs` stands in for the server. To package it, set
  `APEX_SERVER_DIST`, `APEX_WEB_DIST` and `APEX_RUNNER_DIST` to directories with
  an `index.js`, `index.html` and `index.js`.
- `APEX_E2E_EXECUTABLE=release/linux-unpacked/apexbuild` runs the app tests
  against a package that holds the fake server.
- `test:packaged` needs a package made from the real builds (`npm run build` in
  the root, then `npm run package -- --dir`). No model is called and your own
  credentials and sign-ins are left out, so it passes without a network: `unshare -rn sh -c 'ip link set lo up && xvfb-run -a npm run test:packaged'`.
- The app drops inherited `APEX_*` variables. A test turns the scripted runtime
  on with `test-env.json` in the app's `resources` (see `src/main/env.ts`).
- If Electron's binary is missing, run `npx install-electron`.

## Agents on this computer

Claude Code, Codex and Pi come with the app. They run guarded, in a folder of
their own: Claude Code has a shell only where its sandbox works, Codex needs its
sandbox and refuses to run without it (always on Windows, and on Ubuntu 24.04 as
installed), and Pi has no shell. "Full access to this computer" on an agent's
page lifts that for one agent. What each system needs: `docs/architecture.md` §10.

## Installers

Package each platform on that platform: only the installed agent SDK binaries
of the building machine go into the app (`scripts/stage.mjs`). Build first
(`npm run build` in the root). The repository has no CI workflow for it.

- Linux: the `.deb` needs the system's `xz` and `ar`
  (`apt install xz-utils binutils`); without them electron-builder fails in
  `fpm`. On Ubuntu 24.04 and newer the AppImage needs unprivileged user
  namespaces (or `--no-sandbox`); the `.deb` doesn't.
- Nothing is signed with a certificate. Windows: SmartScreen → More info → Run
  anyway. macOS: move the app to Applications, then
  `xattr -dr com.apple.quarantine /Applications/ApexBuild.app`.

Settings, data and logs are under Electron's `userData` directory
(`%APPDATA%\ApexBuild`, `~/.config/ApexBuild`, `~/Library/Application Support/ApexBuild`;
logs on macOS: `~/Library/Logs/ApexBuild`).
