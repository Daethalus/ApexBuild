// Before packaging: check that the builds are there, and collect the agent
// SDKs' packages (with their platform-specific binaries) into stage/. Only what
// is installed for this machine's platform is found, so package each platform
// on that platform.
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BUNDLE } from "../src/main/paths.ts";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(desktop, "../..");

for (const [name, part] of Object.entries(BUNDLE)) {
  const directory = path.resolve(process.env[`APEX_${name.toUpperCase()}_DIST`] ?? path.join(root, part.from));
  if (!existsSync(path.join(directory, part.entry))) {
    console.error(`Nothing to package: ${path.join(directory, part.entry)} is missing. Build the ${name} first.`);
    process.exit(1);
  }
}

export const SDKS = ["@anthropic-ai/claude-agent-sdk", "@openai/codex-sdk"];

/** Node's lookup: the nearest `node_modules/<name>` from `from` up to the root. */
function find(name, from) {
  for (let directory = from; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, "node_modules", name);
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
    if (directory === root || directory === path.dirname(directory)) return null;
  }
}

const stage = path.join(desktop, "stage");
rmSync(stage, { recursive: true, force: true });
const found = new Set();
function collect(name, from) {
  const directory = find(name, from);
  // Optional dependencies of other platforms are not installed.
  if (!directory || found.has(directory)) return;
  found.add(directory);
  const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
  const needed = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
  for (const dependency of Object.keys(needed)) collect(dependency, directory);
}
for (const sdk of SDKS) {
  const from = path.join(root, "packages/runner");
  collect(sdk, existsSync(from) ? from : root);
}

const modules = path.join(root, "node_modules");
for (const directory of found) {
  // Keep the layout: hoisted packages at the top, nested versions where they are.
  const relative = directory.startsWith(modules + path.sep)
    ? path.relative(modules, directory)
    : path.relative(directory.slice(0, directory.lastIndexOf(`${path.sep}node_modules${path.sep}`) + "/node_modules".length), directory);
  cpSync(directory, path.join(stage, "node_modules", relative), {
    recursive: true,
    dereference: true,
    // Nested packages are collected on their own.
    filter: (file) => !path.relative(directory, file).split(path.sep).includes("node_modules"),
  });
}
console.log(found.size ? `Staged ${found.size} agent SDK packages.` : "No agent SDK is installed; nothing staged.");
