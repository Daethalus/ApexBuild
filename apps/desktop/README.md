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

The first start asks whether to work on this computer or on a server. Later that is
changed in the menu under your name. To be asked again, quit the app and
delete `settings.json`, next to the folder that Help → Open data folder opens.

Closing the window leaves the app in the tray (macOS: the menu bar), with its agents
still working. Quit from the icon's menu, or with Window → Quit (macOS: ApexBuild → Quit).
On a Linux desktop without a tray, start the app again to get the window back.

## Work on it

In `apps/desktop`:

```sh
npm run dev         # needs the builds; `npm run dev:desktop` in the root makes them
npm run typecheck
npm test            # unit, lifecycle and app tests with a fake server; needs a display
                    # (in two parts: npm run test:unit, npm run test:e2e)
xvfb-run -a -s -noreset npm test     # on a headless Linux machine
npm run package     # installers in release/, for the platform it runs on
npm run package -- --dir             # unpacked only
npm run test:packaged                # the packaged app with the real server
```

- Development from source files: `APEX_DESKTOP_SERVER_ENTRY=../server/src/index.ts npm run dev`
  (the override is ignored in a packaged app; so is `APEX_DESKTOP_WEB_DIR`).
- `tests/fake-server.mjs` stands in for the server. To package it, set
  `APEX_SERVER_DIST`, `APEX_WEB_DIST` and `APEX_RUNNER_DIST` to directories with
  an `index.js`, `index.html` and `index.js`.
- With `APEX_E2E_SHOTS=<directory>` the app tests write screenshots there, and
  a failed one its windows and the app's logs.
- `APEX_E2E_EXECUTABLE=release/linux-unpacked/apexbuild` runs the app tests
  against a package that holds the fake server.
- `test:packaged` needs a package made from the real builds (`npm run build` in
  the root, then `npm run package -- --dir`). No model is called and your own
  credentials and sign-ins are left out, so it passes without a network: `unshare -rn sh -c 'ip link set lo up && xvfb-run -a -s -noreset npm run test:packaged'`.
- The app drops inherited `APEX_*` variables, except `APEX_IMAGE`. A test turns the scripted runtime
  on with `test-env.json` in the app's `resources` (see `src/main/env.ts`).
- If Electron's binary is missing, run `npx install-electron`.
- On Ubuntu 24.04 and newer, Electron from `node_modules` needs
  `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` (or
  `--no-sandbox`).

## Agents on this computer

Claude Code, Codex and Pi come with the app. Agents run in one of two ways, chosen in the
setup on the first start, and later under Settings → This computer.

**In containers**, with every tool and without access to the rest of the computer. It
needs Docker or Podman. The app takes the one your terminal uses: `PATH`, `DOCKER_HOST`,
`DOCKER_CONTEXT`, `DOCKER_CONFIG` and the like come from the login shell, and the
installers' own folders are searched too (`src/main/env.ts`). Turning it on downloads
ApexBuild's image of the app's version, more than 600 MB; without a published one, see
[docs/deploy.md](../../docs/deploy.md#build-the-image-yourself). Quitting removes the
containers; what a killed app leaves goes at the next start. BoxLite, which runs sandboxes, is
in that image and not in the app. On macOS and Windows this wasn't tried yet.

**Directly on the computer**, the way the app starts out. They then run guarded, in a folder of
their own: Claude Code has a shell only where its sandbox works, Codex needs its
sandbox and refuses to run without it (always on Windows, and on Ubuntu 24.04 as
installed), and Pi has no shell. "Full access to this computer" in
Settings → This computer lifts that for all agents. What each system needs: `docs/architecture.md` §10.

## From other devices

Your phone, or another computer, can use the ApexBuild on this one. Settings → This computer →
Other devices:

1. Turn on "Allow other devices to connect" and choose the network. **Tailscale** works from
   anywhere and is encrypted; it has to run on both devices. **Local network** is plain http,
   which others in the same Wi-Fi could read.
2. On the other device, open the address shown there, such as `http://100.101.102.103:47800`, in a
   browser, the [Android app](../android/README.md) or this app ("Connect to a server…").
3. Choose "Pair a device" here and enter its code there. It counts once, for 5 minutes.

The computer has to be on, with ApexBuild running; the window may be closed. There are no
passwords. A paired device can do what you can do here, starting agents included, except change
which devices connect, turn on full access, create API keys, connect MCP clients or set up GitHub.
Remove a lost one in the same place. What exactly happens: `docs/architecture.md` §5.9.

- **MCP clients** on other devices use the same address with `/mcp` and an API key, made on this
  computer under Settings → API keys. A key isn't removed with a device.
- **https**, which a browser wants for notifications: `tailscale serve --bg 47800` on this
  computer, then open the address it prints (47800 is the port in the address above). Tailscale must be on here.
- **Nothing answers?** The computer's firewall may be blocking ApexBuild. Allow it for private
  networks, or the port in the address.

## Installers

Package each platform on that platform: only the installed agent SDK binaries
of the building machine go into the app (`scripts/stage.mjs`). Build first
(`npm run build` in the root). `apps/desktop` and `apps/server` must have the same
version: it names the image the app downloads.

The workflow `.github/workflows/desktop.yml` does this on GitHub for each push to `main`, and
by hand with Actions → Desktop → Run workflow. When pushes come faster than it builds, only
the newest of them is built. It builds Windows x64 (`.exe`), macOS Apple silicon (`.dmg`,
`.zip`) and Linux x64 (`.AppImage`, `.deb`).

**Each run from `main` makes a new [release](https://github.com/Daethalus/ApexBuild/releases)**,
`desktop-v<version>-build.<number of the run>`, with the installers of the systems that
passed all tests:

- "Latest" always has all three systems. A release that lacks one is marked "Pre-release".
- To add the missing one, open the run and choose "Re-run failed jobs" (GitHub allows it for 30 days). That is also
  what to do when GitHub had no Mac free ("The job was not acquired by Runner").
- When no system passed there is only the tag, for such a re-run.
- Another branch, or Run workflow for a single system, is a trial: no release.
- Releases stay until somebody deletes them, about 2 GB each.

The version is the app's and only changes by hand; raise it as
[docs/deploy.md](../../docs/deploy.md#publish-the-image) says.

The run itself has the installers too, as the artifacts `ApexBuild-<system>-<arch>` (kept 7 days;
GitHub wants you signed in). They are there before the unit, app and packaged tests run, so
also when one fails; screenshots and logs are then in `test-output-<system>-<arch>`.

The installers are large (Linux's two about 820 MB). For a private repository
they count against GitHub's artifact storage (500 MB on the Free plan), and an
upload over the quota fails: delete the artifacts of old runs once downloaded,
or allow paid storage in the billing settings.

- Linux: the `.deb` needs the system's `xz` and `ar`
  (`apt install xz-utils binutils`); without them electron-builder fails in
  `fpm`. On Ubuntu 24.04 and newer the AppImage needs unprivileged user
  namespaces (or `--no-sandbox`); the `.deb` doesn't.
- Nothing is signed with a certificate (macOS only ad hoc). Windows:
  SmartScreen → More info → Run anyway. macOS: move the app to Applications, then
  `xattr -dr com.apple.quarantine /Applications/ApexBuild.app`.

Settings, data and logs are under Electron's `userData` directory
(`%APPDATA%\ApexBuild`, `~/.config/ApexBuild`, `~/Library/Application Support/ApexBuild`;
logs on macOS: `~/Library/Logs/ApexBuild`).
