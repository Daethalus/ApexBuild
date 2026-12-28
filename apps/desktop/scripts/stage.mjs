// Before packaging: check that the builds are there, and collect into stage/ what
// the runner's bundle can't hold: the two native binaries' packages and Pi's
// package folder. Only what is installed for this machine's platform is found,
// so package each platform on that platform.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { agentFiles, BUNDLE } from "../src/main/paths.ts";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(desktop, "../..");

// The packaged server asks the registry for the image of its own version, which
// has to be the app's. The script says so when they differ.
if (spawnSync(process.execPath, [path.join(root, "scripts/version.mjs")], { stdio: ["ignore", "ignore", "inherit"] }).status !== 0) process.exit(1);

for (const [name, part] of Object.entries(BUNDLE)) {
  const directory = path.resolve(process.env[`APEX_${name.toUpperCase()}_DIST`] ?? path.join(root, part.from));
  if (!existsSync(path.join(directory, part.entry))) {
    console.error(`Nothing to package: ${path.join(directory, part.entry)} is missing. Build the ${name} first.`);
    process.exit(1);
  }
}

/** Node's lookup: the nearest `node_modules/<name>` from `from` up to the root. */
function find(name, from) {
  for (let directory = from; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, "node_modules", name);
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
    if (directory === root || directory === path.dirname(directory)) {
      console.error(`Nothing to package: ${name} is not installed. Run npm ci, with optional dependencies.`);
      process.exit(1);
    }
  }
}

const stage = path.join(desktop, "stage");
rmSync(stage, { recursive: true, force: true });
for (const { name, file } of agentFiles(process.platform, process.arch)) {
  const directory = find(name, path.join(root, "packages/runner"));
  if (!existsSync(path.join(directory, file))) {
    console.error(`Nothing to package: ${path.join(directory, file)} is missing.`);
    process.exit(1);
  }
  cpSync(directory, path.join(stage, "node_modules", name), {
    recursive: true,
    dereference: true,
    // Dependencies and Pi's own builds are in the runner's bundle already.
    // Codex's voice host (50 MB) only serves its terminal app's voice mode.
    filter: (source) =>
      !/(^|\/)(node_modules|dist\/bundle|codex-resources\/voice)(\/|$)|\.(map|d\.ts)$/.test(
        path.relative(directory, source).split(path.sep).join("/"),
      ),
  });
}
console.log("Staged the agent runtimes' files.");
