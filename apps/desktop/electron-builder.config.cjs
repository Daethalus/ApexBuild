// Unsigned builds for macOS, Windows and Linux. No auto-update.
//
// The server, the web app and the runner go to `resources/` as plain files: the
// server and runner are run by a Node child process, and the agent runtimes' native
// binaries must be real files to be executed. APEX_SERVER_DIST, APEX_WEB_DIST
// and APEX_RUNNER_DIST replace the sources (used to package the fake server).
const { existsSync } = require("node:fs");
const path = require("node:path");

const { BUNDLE } = require("./src/main/paths.ts");

const root = path.resolve(__dirname, "../..");
const source = (name) => path.resolve(process.env[`APEX_${name.toUpperCase()}_DIST`] ?? path.join(root, BUNDLE[name].from));

const bundled = Object.keys(BUNDLE).map((name) => ({ from: source(name), to: BUNDLE[name].to, filter: ["**/*", "!**/*.map"] }));

// Plain `.js` outside a package would be taken for CommonJS.
const modulePackages = ["server", "runner"]
  .filter((name) => !existsSync(path.join(source(name), "package.json")))
  .map((name) => ({ from: "resources/module-package.json", to: `${BUNDLE[name].to}/package.json` }));

// The files the runner loads at run time instead of bundling them (scripts/stage.mjs);
// electron-builder only copies a `node_modules` directory that is named as a source.
const natives = [
  path.join(source("runner"), "node_modules"),
  path.join(__dirname, "stage/node_modules"),
]
  .filter((directory) => existsSync(directory))
  .map((from) => ({ from, to: `${BUNDLE.runner.to}/node_modules`, filter: ["**/*"] }));

module.exports = {
  appId: "app.apexbuild.desktop",
  productName: "ApexBuild",
  electronVersion: require("electron/package.json").version,
  directories: { output: "release", buildResources: "assets" },
  files: ["dist/**/*", "assets/icon.png", "package.json"],
  extraResources: [...bundled, ...modulePackages, ...natives],
  asar: true,
  npmRebuild: false,
  publish: null,
  // The npm name `@apex/desktop` must not end up in file or package names.
  artifactName: "ApexBuild-${version}-${arch}.${ext}",
  deb: { packageName: "apexbuild" },
  mac: {
    category: "public.app-category.developer-tools",
    target: ["dmg", "zip"],
    icon: "assets/icon.png",
    // Ad-hoc: Apple silicon refuses to run a binary with no signature at all.
    identity: "-",
    // The agent runtimes' binaries are signed by their makers, or by their
    // linker: an ad-hoc signature would replace that and drop their entitlements.
    signIgnore: ["/Contents/Resources/runner/node_modules/"],
    hardenedRuntime: false,
    gatekeeperAssess: false,
  },
  win: { target: ["nsis"], icon: "assets/icon.png" },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true },
  linux: {
    category: "Development",
    target: ["AppImage", "deb"],
    icon: "assets/icon.png",
    executableName: "apexbuild",
    maintainer: "ApexBuild <noreply@apexbuild.invalid>",
  },
};
