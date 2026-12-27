// Says what a build made and how to install it, for the job summary of
// .github/workflows/desktop.yml. Prints to stdout.
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const release = path.join(import.meta.dirname, "../release");
const installers = (existsSync(release) ? readdirSync(release) : []).filter((name) => /\.(exe|dmg|zip|AppImage|deb)$/.test(name));

const open = {
  win32: [
    "Run the `.exe`. SmartScreen warns about an unknown publisher: **More info → Run anyway**.",
  ],
  darwin: [
    "Open the `.dmg` and drag ApexBuild to Applications (or unpack the `.zip` there).",
    "It is not signed by a registered developer, so macOS blocks it. Once, in Terminal:",
    "`xattr -dr com.apple.quarantine /Applications/ApexBuild.app`",
  ],
  linux: [
    "Debian, Ubuntu: `sudo apt install ./ApexBuild-*.deb`",
    "AppImage (the download drops the executable bit): `chmod +x ApexBuild-*.AppImage && ./ApexBuild-*.AppImage`.",
    "On Ubuntu 24.04 and newer the AppImage also needs `--no-sandbox` or unprivileged user namespaces; the `.deb` does not.",
  ],
};

console.log(`## ApexBuild desktop, ${process.platform} ${process.arch}\n`);
if (!installers.length) {
  console.log("**No installer was made.** See the failed step above.");
} else {
  console.log("| File | Size |\n| --- | --- |");
  for (const name of installers) console.log(`| \`${name}\` | ${(statSync(path.join(release, name)).size / 1e6).toFixed(1)} MB |`);
  console.log(`\nDownload them under **Artifacts** on the run's summary page.\n`);
  console.log((open[process.platform] ?? []).join("\n\n"));
}
