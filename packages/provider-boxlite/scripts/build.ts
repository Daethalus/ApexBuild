// Bundles what runs in the helper container into `dist/host/`, which the image has
// as /app/boxlite: the daemon, the client command, the command for the sessions'
// files while sandboxes are off, and the box's two scripts.
// BoxLite itself stays outside of it, in a `node_modules` next to them: its
// addon is one file per platform.
import { cpSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist", "host");

rmSync(out, { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: ["host/daemon.ts", "host/client.ts", "host/session-files-command.ts"],
  outdir: out,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["@boxlite-ai/boxlite"],
  legalComments: "none",
  logLevel: "info",
});
cpSync(path.join(root, "guest"), path.join(out, "guest"), { recursive: true });
writeFileSync(path.join(out, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
