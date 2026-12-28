// Bundles the runner into dist/. All JavaScript goes in, so the packaged app
// needs no dependency tree. Left outside are only files that can't be bundled:
// the Claude Code and Codex binaries and Pi's package folder, which the runner
// finds in node_modules or through APEX_CLAUDE_PATH, APEX_CODEX_PATH and
// PI_PACKAGE_DIR.
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const pi = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
rmSync(dist, { recursive: true, force: true });

await build({
  absWorkingDir: root,
  // Pi starts its image resizing worker from a file next to the running code.
  entryPoints: { index: "scripts/entry.mjs", "image-resize-worker": path.join(pi, "utils/image-resize-worker.js") },
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // Bundled CommonJS packages expect these, which ES modules lack.
  define: { __dirname: "__apexDirname", __filename: "__apexFilename" },
  banner: {
    js: [
      'import { createRequire as __apexCreateRequire } from "node:module";',
      'import { fileURLToPath as __apexFileURLToPath } from "node:url";',
      "const require = __apexCreateRequire(import.meta.url);",
      "const __apexFilename = __apexFileURLToPath(import.meta.url);",
      'const __apexDirname = __apexFileURLToPath(new URL(".", import.meta.url)).replace(/[\\\\/]$/, "");',
    ].join("\n"),
  },
  logLevel: "warning",
});

// The image library Pi reads and resizes pictures with loads this from its own folder.
const photon = createRequire(path.join(pi, "index.js")).resolve("@silvia-odwyer/photon-node");
copyFileSync(path.join(path.dirname(photon), "photon_rs_bg.wasm"), path.join(dist, "photon_rs_bg.wasm"));
writeFileSync(path.join(dist, "package.json"), '{ "type": "module" }\n');
