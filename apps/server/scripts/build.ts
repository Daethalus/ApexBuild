// Bundles the server into `dist/`: one `index.js` with its dependencies, and
// the files it reads at run time next to it (`database/`, `knowledge/`).
// Run it with Node 24 or Electron's Node: `node dist/index.js`.
import { cpSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist");

rmSync(out, { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: "linked",
  legalComments: "none",
  logLevel: "info",
  // CommonJS dependencies call `require` for Node's own modules.
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
for (const folder of ["database", "knowledge"]) {
  cpSync(path.join(root, folder), path.join(out, folder), { recursive: true });
}
// `dist/` can be copied anywhere, away from this package.json.
writeFileSync(path.join(out, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
