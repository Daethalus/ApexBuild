# ApexBuild desktop app

An Electron shell around the server (`docs/architecture.md` §7).

```sh
npm run dev         # needs apps/server/dist and apps/web/dist;
                    # `npm run dev:desktop` at the root builds them first
npm run typecheck
npm test            # unit, lifecycle and app tests; needs a display
xvfb-run -a npm test                 # on a headless Linux machine
npm run package     # installers in release/, for the platform it runs on
npm run package -- --dir             # unpacked only
```

- Development from source files: `APEX_DESKTOP_SERVER_ENTRY=../server/src/index.ts npm run dev`
  (the override is ignored in a packaged app; so is `APEX_DESKTOP_WEB_DIR`).
- `tests/fake-server.mjs` stands in for the server. To package it, set
  `APEX_SERVER_DIST`, `APEX_WEB_DIST` and `APEX_RUNNER_DIST` to directories with
  an `index.js`, `index.html` and `index.js`.
- `APEX_E2E_EXECUTABLE=release/linux-unpacked/apexbuild` runs the app tests
  against a package that holds the fake server.
- If Electron's binary is missing, run `npx install-electron`.
- Package each platform on that platform: only the installed agent SDK binaries
  of the building machine go into the app (`scripts/stage.mjs`). Build the
  runner first: `npm run build -w packages/runner`.
- Settings, data and logs are under Electron's `userData` directory (logs on
  macOS: `~/Library/Logs/ApexBuild`).
