// The installers of each system, by the name its job has in .github/workflows/desktop.yml.
// For the job summary (summary.mjs) and the release (release.mjs).
export type System = "windows" | "macos" | "linux";

export const SYSTEMS: Record<System, { label: string; extensions: string[]; open: string[] }> = {
  windows: {
    label: "Windows x64",
    extensions: ["exe"],
    open: ["Run the `.exe`. SmartScreen warns about an unknown publisher: **More info → Run anyway**."],
  },
  macos: {
    label: "macOS, Apple silicon",
    extensions: ["dmg", "zip"],
    open: [
      "Open the `.dmg` and drag ApexBuild to Applications (or unpack the `.zip` there).",
      "It is not signed by a registered developer, so macOS blocks it. Once, in Terminal:",
      "`xattr -dr com.apple.quarantine /Applications/ApexBuild.app`",
    ],
  },
  linux: {
    label: "Linux x64",
    extensions: ["AppImage", "deb"],
    open: [
      "Debian, Ubuntu: `sudo apt install ./ApexBuild-*.deb`",
      "AppImage (the download drops the executable bit): `chmod +x ApexBuild-*.AppImage && ./ApexBuild-*.AppImage`.",
      "On Ubuntu 24.04 and newer the AppImage also needs `--no-sandbox` or unprivileged user namespaces; the `.deb` does not.",
    ],
  },
};

/** The names among `names` that are installers of `system`. */
export const installersOf = (system: System, names: string[]) =>
  names.filter((name) => SYSTEMS[system].extensions.some((extension) => name.endsWith(`.${extension}`)));

/** Whether `names` has every installer of `system`. */
export const hasSystem = (system: System, names: string[]) =>
  SYSTEMS[system].extensions.every((extension) => names.some((name) => name.endsWith(`.${extension}`)));
