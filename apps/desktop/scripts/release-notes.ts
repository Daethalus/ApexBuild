// What a release of the desktop app says, and what kind it is (release.mjs).
import { hasSystem, installersOf, SYSTEMS, type System } from "./installers.ts";

const systems = Object.keys(SYSTEMS) as System[];

/** The number in a tag such as `desktop-v0.1.0-build.16`; null for any other tag. */
export const buildOf = (tag: string) => {
  const match = /^desktop-v.+-build\.(\d+)$/.exec(tag);
  return match ? Number(match[1]) : null;
};

/** The systems whose installers aren't all in `names`. */
export const missingFrom = (names: string[]) => systems.filter((system) => !hasSystem(system, names));

/**
 * "Latest" always has every system, so a release that lacks one is a pre-release. An older
 * run that gets its last system by a re-run doesn't take the place of a newer one.
 * `latest` is the tag that is "Latest" now, if there is one.
 */
export function kindOf(tag: string, names: string[], latest?: string) {
  if (missingFrom(names).length) return "prerelease";
  return latest && (buildOf(latest) ?? 0) > (buildOf(tag) ?? 0) ? "older" : "latest";
}

/**
 * `names` are the release's files. `previous` is the tag of the release before it and
 * `latest` the one that is "Latest" now, if there are any.
 */
export function notes(release: {
  repository: string;
  tag: string;
  commit: string;
  run: string;
  names: string[];
  previous?: string;
  latest?: string;
}) {
  const { repository, tag, commit, run, names, previous, latest } = release;
  const missing = missingFrom(names);
  const present = systems.filter((system) => installersOf(system, names).length);
  const links = (system: System) => installersOf(system, names).map((name) => `[${name}](${repository}/releases/download/${tag}/${name})`);
  const lines = [
    "| System | Download |",
    "| --- | --- |",
    ...present.map((system) => `| ${SYSTEMS[system].label} | ${links(system).join("<br>")} |`),
    "",
  ];
  if (missing.length) {
    const labels = missing.map((system) => SYSTEMS[system].label).join(" and ");
    const other = latest ? ` [The latest release](${repository}/releases/latest) has every system.` : "";
    lines.push(`**Not in this build: ${labels}.** It wasn't built, or a test failed: see [the run](${run}).${other}`, "");
  }
  for (const system of present) lines.push(`### ${SYSTEMS[system].label}`, "", SYSTEMS[system].open.join("\n\n"), "");
  lines.push("---", "", `Built from ${commit} by [this run](${run}).`);
  if (previous) lines.push(`[Changes since build ${buildOf(previous)}](${repository}/compare/${previous}...${tag})`);
  return `${lines.join("\n")}\n`;
}
