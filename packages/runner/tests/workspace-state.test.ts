import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { MAX_WORKSPACE_DIRT } from "@apex/protocol/runner";
import { workspaceState } from "../src/workspace-state.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "apex-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = path.join(root, "work");
  const repo = path.join(work, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  const file = (name: string) => writeFile(path.join(repo, name), "new");
  await mkdir(repo, { recursive: true });
  git("init", "--bare", path.join(root, "origin"));
  git("clone", path.join(root, "origin"), ".");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.com");
  await writeFile(path.join(repo, ".gitignore"), "generated/\n");
  git("add", ".");
  git("commit", "-m", "init");
  git("push", "origin", "HEAD");
  return { work, file, git };
}

test("a pushed clone: what it ignores and what is beside it doesn't count", async (t) => {
  const { work, file, git } = await fixture(t);
  git("init", "generated");
  await file("generated/ignored");
  await mkdir(path.join(work, "attachments"));
  await file("../attachments/photo");
  await file("../build.log");
  // The agent's own, with a commit and a file that are nowhere else.
  git("clone", "-q", ".", "../scratch");
  git("-C", "../scratch", "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "try");
  await file("../scratch/draft");
  assert.deepEqual(await workspaceState(work, ["repo"]), { clean: true });
  assert.deepEqual(await workspaceState(work, []), { clean: true }, "no repositories, nothing to keep");
  assert.deepEqual((await workspaceState(work, ["repo", "scratch"])).dirty, [
    { path: "scratch", kind: "untracked" }, { path: "scratch", kind: "unpushed", detail: "1 commit" },
  ]);
});

test("a clone inside a clone counts, as the outer one's push has only its commit id", async (t) => {
  const { work, git } = await fixture(t);
  git("clone", "-q", ".", "lib/inner");
  git("-C", "lib/inner", "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "try");
  git("add", "-A");
  git("commit", "-q", "-m", "inner");
  git("push", "-q", "origin", "HEAD");
  assert.deepEqual((await workspaceState(work, ["repo"])).dirty, [
    { path: path.join("repo", "lib", "inner"), kind: "unpushed", detail: "1 commit" },
  ]);
});

for (const kind of ["uncommitted", "untracked", "unpushed", "stash"]) {
  test(kind, async (t) => {
    const { work, file, git } = await fixture(t);
    await file(kind === "untracked" ? "new" : ".gitignore");
    if (kind === "unpushed") {
      git("checkout", "--detach");
      git("commit", "-am", "local");
    }
    if (kind === "stash") git("stash");
    const result = await workspaceState(work, ["repo"]);
    assert.equal(result.clean, false);
    assert.deepEqual(result.dirty?.map((d) => [d.path, d.kind]), [["repo", kind]]);
    const detail = { uncommitted: "1 file", unpushed: "1 commit" }[kind];
    assert.equal(result.dirty?.[0].detail, detail);
  });
}

test("unborn HEAD; local commits on another branch", async (t) => {
  const { work, git } = await fixture(t);
  git("init", "../empty");
  assert.deepEqual(await workspaceState(work, ["empty", "repo"]), { clean: true });
  git("checkout", "-b", "local");
  git("commit", "--allow-empty", "-m", "new");
  git("checkout", "-");
  assert.equal((await workspaceState(work, ["repo"])).dirty?.[0].kind, "unpushed");
});

test("a repository named like build output counts", async (t) => {
  const { work, file, git } = await fixture(t);
  for (const name of ["build", "venv"]) {
    git("clone", "-q", ".", `../${name}`);
    await file(`../${name}/draft`);
    assert.deepEqual((await workspaceState(work, [name])).dirty, [{ path: name, kind: "untracked" }]);
  }
});

test("a clone husky was installed in is judged like any other", async (t) => {
  const { work, file, git } = await fixture(t);
  git("config", "core.hooksPath", ".husky/_");
  assert.deepEqual(await workspaceState(work, ["repo"]), { clean: true });
  await file("draft");
  assert.deepEqual((await workspaceState(work, ["repo"])).dirty, [{ path: "repo", kind: "untracked" }]);
});

test("timeout, unsafe config and a clone without .git fail closed", async (t) => {
  const { work, git } = await fixture(t);
  assert.equal((await workspaceState(work, ["repo"], 0)).dirty?.[0].kind, "error");
  git("config", "filter.example.clean", "false");
  assert.equal((await workspaceState(work, ["repo"])).dirty?.[0].kind, "error");
  await rm(path.join(work, "repo", ".git"), { recursive: true });
  assert.deepEqual((await workspaceState(work, ["repo"])).dirty, [{ path: "repo", kind: "error", detail: "No clone any more" }]);
});

test("diagnostics are bounded", async (t) => {
  const { work, file } = await fixture(t);
  await file("draft");
  const clones = Array<string>(MAX_WORKSPACE_DIRT + 1).fill("repo");
  assert.equal((await workspaceState(work, clones)).dirty?.length, MAX_WORKSPACE_DIRT);
});
