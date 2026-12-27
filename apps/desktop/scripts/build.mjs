// Bundles the main and preload scripts and copies the bundled pages.
import { cpSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
rmSync(dist, { recursive: true, force: true });

const common = { bundle: true, platform: "node", format: "cjs", target: "node24", external: ["electron"], absWorkingDir: root };
await build({ ...common, entryPoints: ["src/main/index.ts"], outfile: "dist/main.cjs" });
await build({ ...common, entryPoints: ["src/preload.ts"], outfile: "dist/preload.cjs" });
cpSync(path.join(root, "src/pages"), path.join(dist, "pages"), { recursive: true });
