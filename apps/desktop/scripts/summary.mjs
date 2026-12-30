// Says what a build made and how to install it, for the job summary of
// .github/workflows/desktop.yml. Prints to stdout.
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { installersOf, SYSTEMS } from "./installers.ts";

const release = path.join(import.meta.dirname, "../release");
const system = { win32: "windows", darwin: "macos", linux: "linux" }[process.platform];
const installers = installersOf(system, existsSync(release) ? readdirSync(release) : []);

console.log(`## ApexBuild desktop, ${process.platform} ${process.arch}\n`);
if (!installers.length) {
  console.log("**No installer was made.** See the failed step above.");
} else {
  console.log("| File | Size |\n| --- | --- |");
  for (const name of installers) console.log(`| \`${name}\` | ${(statSync(path.join(release, name)).size / 1e6).toFixed(1)} MB |`);
  console.log(`\nDownload them under **Artifacts** on the run's summary page.\n`);
  console.log(SYSTEMS[system].open.join("\n\n"));
}
