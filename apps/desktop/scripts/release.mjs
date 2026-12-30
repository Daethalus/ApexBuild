// Puts the installers of a run of .github/workflows/desktop.yml into a release on GitHub:
// those of each system whose job passed. A run that is repeated for a failed system adds
// that one to the same release; a file that is there already stays as it is.
//
//   TAG=desktop-v0.1.0-build.16 node release.mjs <directory with the run's artifacts>
//
// The tag has to exist. Needs `gh` and the variables GitHub sets in a job.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { hasSystem, installersOf, SYSTEMS } from "./installers.ts";
import { buildOf, kindOf, missingFrom, notes } from "./release-notes.ts";

const { TAG: tag, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SERVER_URL, GITHUB_SHA, GITHUB_STEP_SUMMARY } = process.env;
const directory = process.argv[2];
const repository = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}`;

const gh = (args, input) => execFileSync("gh", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "inherit"] });
const say = (text) => {
  console.log(text);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${text}\n`);
};

// The artifacts are uploaded before the tests, so having one doesn't mean that it passed.
// A repeated run lists the jobs that passed earlier too.
const { jobs } = JSON.parse(gh(["api", `repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs`]));
const passed = Object.keys(SYSTEMS).filter((system) => jobs.some((job) => job.name === system && job.conclusion === "success"));

const releases = JSON.parse(gh(["release", "list", "--repo", GITHUB_REPOSITORY, "--limit", "100", "--json", "tagName,isLatest,isDraft"]));
const exists = releases.some((release) => release.tagName === tag && !release.isDraft);
const there = exists ? JSON.parse(gh(["release", "view", tag, "--repo", GITHUB_REPOSITORY, "--json", "assets"])).assets.map((asset) => asset.name) : [];

const artifacts = existsSync(directory) ? readdirSync(directory) : [];
const files = passed.flatMap((system) =>
  artifacts
    .filter((artifact) => artifact.startsWith(`ApexBuild-${system}-`))
    .flatMap((artifact) => installersOf(system, readdirSync(path.join(directory, artifact))).map((name) => path.join(directory, artifact, name)))
);
const added = files.filter((file) => !there.includes(path.basename(file)));
const names = [...there, ...added.map((file) => path.basename(file))];

for (const system of passed) {
  if (!hasSystem(system, names)) throw new Error(`The job ${system} passed, but its installers aren't in ${directory}.`);
}

if (!names.length) {
  say("**No release:** no system was built and passed its tests.");
} else {
  const previous = releases
    .filter((release) => !release.isDraft && buildOf(release.tagName) !== null && buildOf(release.tagName) < buildOf(tag))
    .sort((a, b) => buildOf(b.tagName) - buildOf(a.tagName))[0]?.tagName;
  const latest = releases.find((release) => release.isLatest)?.tagName;
  const kind = kindOf(tag, names, latest);
  const text = notes({
    repository,
    tag,
    commit: GITHUB_SHA,
    run: `${repository}/actions/runs/${GITHUB_RUN_ID}`,
    names,
    previous,
    latest,
  });
  const flags = [`--prerelease=${kind === "prerelease"}`, `--latest=${kind === "latest"}`, "--notes-file", "-", "--repo", GITHUB_REPOSITORY];
  if (exists) {
    if (added.length) gh(["release", "upload", tag, ...added, "--repo", GITHUB_REPOSITORY]);
    gh(["release", "edit", tag, ...flags], text);
  } else {
    // gh keeps it a draft until all files are there.
    const [, version, build] = /^desktop-v(.+)-build\.(\d+)$/.exec(tag);
    gh(["release", "create", tag, ...added, "--verify-tag", "--title", `ApexBuild desktop ${version} (build ${build})`, ...flags], text);
  }
  const missing = missingFrom(names).map((system) => SYSTEMS[system].label);
  say(`## [${tag}](${repository}/releases/tag/${tag})\n`);
  for (const name of names) say(`- \`${name}\`${there.includes(name) ? " (was there already)" : ""}`);
  if (missing.length) say(`\n**Missing: ${missing.join(", ")}.** To add it, choose "Re-run failed jobs" on this run.`);
}
