import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildOf, kindOf, missingFrom, notes } from "../../scripts/release-notes.ts";

const windows = ["ApexBuild-0.1.0-x64.exe"];
const macos = ["ApexBuild-0.1.0-arm64.dmg", "ApexBuild-0.1.0-arm64.zip"];
const linux = ["ApexBuild-0.1.0-x86_64.AppImage", "ApexBuild-0.1.0-amd64.deb"];
const all = [...windows, ...macos, ...linux];
const tag = (build: number) => `desktop-v0.1.0-build.${build}`;

describe("release", () => {
  it("knows a build by its tag", () => {
    assert.equal(buildOf(tag(16)), 16);
    assert.equal(buildOf("desktop-v1.0.0-beta.1-build.7"), 7);
    assert.equal(buildOf("v0.1.0"), null);
  });

  it("misses a system that lacks one of its files", () => {
    assert.deepEqual(missingFrom(all), []);
    assert.deepEqual(missingFrom([...windows, macos[0]!, ...linux]), ["macos"]);
  });

  it("is the latest only with every system, and never before a newer one", () => {
    assert.equal(kindOf(tag(16), all), "latest");
    assert.equal(kindOf(tag(16), all, tag(9)), "latest");
    assert.equal(kindOf(tag(16), all, tag(17)), "older");
    assert.equal(kindOf(tag(16), [...windows, ...linux], tag(9)), "prerelease");
  });

  it("links its files and says what is missing", () => {
    const about = { repository: "https://github.com/o/r", tag: tag(16), commit: "abc", run: "https://github.com/o/r/actions/runs/1" };
    const full = notes({ ...about, names: all, previous: tag(15), latest: tag(15) });
    for (const name of all) assert.ok(full.includes(`(https://github.com/o/r/releases/download/${tag(16)}/${name})`), name);
    assert.ok(!full.includes("Not in this build"));
    assert.ok(full.includes(`/compare/${tag(15)}...${tag(16)}`));

    const first = notes({ ...about, names: [...windows, ...linux] });
    assert.match(first, /Not in this build: macOS, Apple silicon\./);
    assert.ok(!first.includes("### macOS"));
    // There is no latest release to point to, nor one to compare with.
    assert.ok(!first.includes("releases/latest") && !first.includes("/compare/"));
  });
});
