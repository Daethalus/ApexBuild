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

test("pushed clone; ignore output, ignored nested clones, empty dirs and restored attachments", async (t) => {
  const { work, file, git } = await fixture(t);
  git("init", "generated");
  await file("generated/ignored");
  await mkdir(path.join(work, "node_modules"));
  await file("../node_modules/lib");
  await mkdir(path.join(work, "empty"));
  await mkdir(path.join(work, "attachments"));
  await file("../attachments/photo");
  assert.deepEqual(await workspaceState(work, [{ path: "attachments/photo" }]), { clean: true });
  assert.deepEqual(await workspaceState(work, []), {
    clean: false, dirty: [{ path: path.join("attachments", "photo"), kind: "outside" }],
  });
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
    const result = await workspaceState(work, []);
    assert.equal(result.clean, false);
    assert.deepEqual(result.dirty?.map((d) => [d.path, d.kind]), [["repo", kind]]);
    const detail = { uncommitted: "1 file", unpushed: "1 commit" }[kind];
    assert.equal(result.dirty?.[0].detail, detail);
  });
}

test("unborn HEAD; local commits on another branch", async (t) => {
  const { work, git } = await fixture(t);
  git("init", "../empty");
  assert.deepEqual(await workspaceState(work, []), { clean: true });
  git("checkout", "-b", "local");
  git("commit", "--allow-empty", "-m", "new");
  git("checkout", "-");
  assert.equal((await workspaceState(work, [])).dirty?.[0].kind, "unpushed");
});

test("a repository or a folder of results named like build output counts", async (t) => {
  const { work, file, git } = await fixture(t);
  for (const name of ["build", "venv"]) {
    git("clone", "-q", ".", `../${name}`);
    await file(`../${name}/draft`);
    assert.deepEqual((await workspaceState(work, [])).dirty, [{ path: name, kind: "untracked" }]);
    await rm(path.join(work, name), { recursive: true });
  }
  await mkdir(path.join(work, "out"));
  await file("../out/report.pdf");
  assert.deepEqual((await workspaceState(work, [])).dirty, [{ path: path.join("out", "report.pdf"), kind: "outside" }]);
});

test("a clone husky was installed in is judged like any other", async (t) => {
  const { work, file, git } = await fixture(t);
  git("config", "core.hooksPath", ".husky/_");
  assert.deepEqual(await workspaceState(work, []), { clean: true });
  await file("draft");
  assert.deepEqual((await workspaceState(work, [])).dirty, [{ path: "repo", kind: "untracked" }]);
});

test("timeout and unsafe config fail closed", async (t) => {
  const { work, git } = await fixture(t);
  assert.equal((await workspaceState(work, [], 0)).dirty?.[0].kind, "error");
  git("config", "filter.example.clean", "false");
  assert.equal((await workspaceState(work, [])).dirty?.[0].kind, "error");
});

test("outside diagnostics are bounded", async (t) => {
  const { work, file } = await fixture(t);
  for (let i = 0; i <= MAX_WORKSPACE_DIRT; i++) await file("../" + i);
  assert.equal((await workspaceState(work, [])).dirty?.length, MAX_WORKSPACE_DIRT);
});
