// For the Dockerfile: collects what the runner's bundle can't hold (Claude Code,
// Codex and Pi's package folder) for one Linux architecture, at paths that are
// the same on every one: <out>/claude, <out>/codex and <out>/pi.
//
//   node deploy/stage-agents.mjs amd64|arm64 <out>
import { cpSync, existsSync } from "node:fs";
import path from "node:path";

import { agentFiles } from "../apps/desktop/src/main/paths.ts";

const [target, out] = process.argv.slice(2);
const arch = { amd64: "x64", arm64: "arm64" }[target];
if (!arch || !out) throw new Error("Usage: node deploy/stage-agents.mjs amd64|arm64 <out>");

const names = { APEX_CLAUDE_PATH: "claude", APEX_CODEX_PATH: "codex", PI_PACKAGE_DIR: "pi" };
for (const { variable, name, file } of agentFiles("linux", arch)) {
  const directory = path.resolve(import.meta.dirname, "../node_modules", name);
  if (!existsSync(path.join(directory, file))) throw new Error(`${path.join(directory, file)} is missing.`);
  // Codex: the folder above bin/, without the platform's name in the path.
  const from = variable === "APEX_CODEX_PATH" ? path.dirname(path.dirname(path.join(directory, file))) : directory;
  cpSync(from, path.join(out, names[variable]), {
    recursive: true,
    dereference: true,
    filter: (source) => {
      const inside = path.relative(from, source).split(path.sep).join("/");
      // Dependencies and Pi's own builds are in the runner's bundle already;
      // Codex's voice files are for its terminal app.
      return !/(^|\/)(node_modules|dist\/bundle)(\/|$)|\.(map|d\.ts)$|^codex-resources\/voice(\/|$)/.test(inside);
    },
  });
}
