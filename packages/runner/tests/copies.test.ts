// Clones that borrow from the worker's copy of a repository, with real git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test, type TestContext } from "node:test";

import type { GitAssignment } from "@apex/protocol/runner";

import type { Backend } from "../src/backend.ts";
import { borrowedCopies, copyOf, copyWithObjects } from "../src/git/copies.ts";
import { GitWorkspace } from "../src/git/workspace.ts";
import { workspaceState } from "../src/workspace-state.ts";

const ID = "0d8f3b52-6a53-4b8e-9d0f-0123456789ab";
const OTHER = "11111111-6a53-4b8e-9d0f-0123456789ab";
const WORK = "apex/1234abcd";

before(() => {
  process.env.APEX_GIT_ALLOWED_PROTOCOLS = "https,file";
});
beforeEach(() => {
  delete process.env.APEX_REPOSITORY_COPIES;
});
after(() => {
  delete process.env.APEX_REPOSITORY_COPIES;
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();

/** A repository with two commits, the worker's copy of it, and a session's directory. */
async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "apex-copies-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const bare = path.join(root, "web.git");
  const seed = path.join(root, "seed");
  const copies = path.join(root, "copies");
  const workdir = path.join(root, "work");
  for (const dir of [seed, workdir, path.join(copies, ID)]) await mkdir(dir, { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(seed, "init", "-q", "-b", "main");
  const url = `file://${bare.replaceAll("\\", "/")}`;
  git(seed, "remote", "add", "origin", url);
  const commit = async (name: string, text: string) => {
    await writeFile(path.join(seed, name), text);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", `${name}: ${text.trim()}`);
    git(seed, "push", "-q", "origin", "main");
    return git(seed, "rev-parse", `HEAD:${name}`);
  };
  const old = await commit("hello.txt", "first\n");
  await commit("hello.txt", "second\n");
  const copy = path.join(copies, ID, "repository.git");
  git(root, "clone", "-q", "--bare", url, copy);
  process.env.APEX_REPOSITORY_COPIES = copies;

  const logs: string[] = [];
  const open = async (restore: GitAssignment["restore"] = [], id: string | undefined = ID) => {
    const backend = {
      gitAccess: async () => ({ ok: true, repository: { ...(id && { id }), name: "web", url, defaultBranch: "main" }, auth: null }),
      reportGitState: async () => true,
    } as unknown as Backend;
    const workspace = await GitWorkspace.create({
      workdir, runId: "run-1", agentName: "Tester", backend, log: (...args) => logs.push(args.join(" ")),
      git: { workBranch: WORK, author: { name: "T", email: "t@example.com" }, restore },
    });
    t.after(() => workspace.close());
    await workspace.restore(new AbortController().signal);
    const tool = (name: string, input = {}) =>
      workspace.tools().find((each) => each.name === name)!.execute({ repository: "web", ...input }, new AbortController().signal);
    return { workspace, tool };
  };
  const clone = path.join(workdir, "web");
  const alternates = path.join(clone, ".git/objects/info/alternates");
  /** Whether git finds an object without the network. */
  const has = (sha: string) => {
    try {
      execFileSync("git", ["cat-file", "-e", sha], { cwd: clone, stdio: "pipe", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
      return true;
    } catch {
      return false;
    }
  };
  return { root, bare, seed, copy, copies, workdir, clone, alternates, logs, old, commit, open, has };
}

const again: GitAssignment["restore"] = [{ repository: "web", branch: WORK, baseBranch: "main" }];

test("a clone borrows from the copy, has old files at hand, and is pushed like any other", async (t) => {
  const { clone, alternates, copy, workdir, bare, old, open, has } = await setup(t);
  const { tool, workspace } = await open();
  const cloned = await tool("clone_repository");
  assert.match(cloned.text, /Cloned web/);
  assert.equal(path.normalize((await readFile(alternates, "utf8")).trim()), path.join(copy, "objects"));
  assert.ok(has(old), "an earlier version of a file, which a clone without a copy leaves out");
  assert.equal(git(clone, "count-objects").split(" ")[0], "0", "nothing was downloaded");
  assert.deepEqual(await borrowedCopies(workdir), [ID]);
  assert.deepEqual(await workspaceState(workdir, await workspace.folders()), { clean: true });

  await writeFile(path.join(clone, "new.txt"), "new\n");
  const pushed = await tool("push_repository", { message: "more" });
  assert.match(pushed.text, /Pushed 1 commit/);
  await writeFile(path.join(clone, "left.txt"), "left\n");
  await workspace.finalize();
  assert.equal(git(bare, "show", `${WORK}:left.txt`), "left");
});

test("a copy that is behind: the rest is downloaded", async (t) => {
  const { clone, commit, open } = await setup(t);
  await commit("later.txt", "later\n");
  const { tool } = await open();
  await tool("clone_repository");
  assert.equal((await readFile(path.join(clone, "later.txt"), "utf8")).trim(), "later");
});

test("the next run goes on in a clone that borrows", async (t) => {
  const { clone, alternates, open, commit } = await setup(t);
  await (await open()).tool("clone_repository");
  await writeFile(path.join(clone, "mine.txt"), "mine\n");
  await commit("later.txt", "later\n");
  const { workspace, tool } = await open(again);
  assert.match(workspace.environmentNote(), /1 uncommitted change/);
  assert.ok(existsSync(alternates));
  assert.match((await tool("fetch_repository")).text, /up to date|Changed/);
});

test("no copy, no id, or no place for copies: an ordinary clone", async (t) => {
  for (const without of ["copy", "id", "place"]) {
    await t.test(without, async (t) => {
      const { alternates, clone, copy, workdir, old, open, has } = await setup(t);
      if (without === "copy") await rm(copy, { recursive: true });
      if (without === "place") delete process.env.APEX_REPOSITORY_COPIES;
      const { tool } = await open([], without === "id" ? "" : ID);
      assert.match((await tool("clone_repository")).text, /Cloned web/);
      assert.ok(!existsSync(alternates));
      assert.ok(!has(old));
      assert.equal(git(clone, "status", "--porcelain"), "");
      assert.deepEqual(await borrowedCopies(workdir), without === "place" ? undefined : []);
    });
  }
});

test("a damaged copy costs time, not the clone", async (t) => {
  for (const damage of ["without what its branches point to", "no repository at all"]) {
    await t.test(damage, async (t) => {
      const { alternates, clone, copy, workdir, logs, open } = await setup(t);
      const broken = async () => {
        const gone = damage === "no repository at all" ? copy : path.join(copy, "objects/pack");
        await rm(gone, { recursive: true });
        await mkdir(gone);
      };
      // One that a clone borrows from already, too: git would start thousands of processes.
      await (await open()).tool("clone_repository");
      await writeFile(path.join(clone, "mine.txt"), "mine\n");
      await broken();
      const next = await open(again);
      assert.match(next.workspace.environmentNote(), /moved to \.\/web\.old/);
      assert.equal((await readFile(path.join(workdir, "web.old/mine.txt"), "utf8")).trim(), "mine");
      assert.ok(!existsSync(alternates));
      assert.equal(git(clone, "status", "--porcelain"), "");
      assert.match(logs.join("\n"), /copy of a repository can't be used/);

      await rm(clone, { recursive: true });
      const { tool } = await open();
      assert.match((await tool("clone_repository")).text, /Cloned web/);
      assert.ok(!existsSync(alternates));
    });
  }
});

test("the copy is gone: what a clone borrowed is downloaded, or the clone is moved aside; the work in it stays", async (t) => {
  for (const remote of ["answers", "keeps to itself"]) {
    await t.test(`a remote that ${remote}`, async (t) => {
      const { bare, workdir, clone, copy, root, open } = await setup(t);
      await (await open()).tool("clone_repository");
      await writeFile(path.join(clone, "mine.txt"), "mine\n");
      git(clone, "add", "-A");
      git(clone, "commit", "-q", "-m", "mine");
      await rename(copy, path.join(root, "elsewhere"));
      // Git asks for what is missing by itself, without the run's credentials. A private repository then refuses.
      if (remote !== "answers") for (const name of ["remote.origin.promisor", "remote.origin.partialclonefilter"]) git(clone, "config", "--unset", name);
      const { workspace } = await open(again);
      const aside = path.join(workdir, "web.old");
      if (remote === "answers") {
        assert.match(workspace.environmentNote(), /1 commit that weren't pushed/);
        assert.ok(!existsSync(aside));
        assert.equal(git(clone, "log", "-1", "--format=%s"), "mine");
      } else {
        assert.match(workspace.environmentNote(), /moved to \.\/web\.old/);
        assert.equal(git(clone, "status", "--porcelain"), "");
        assert.equal(git(clone, "rev-parse", "HEAD"), git(bare, "rev-parse", "main"));
      }
      // Still named as borrowing, so that the copy isn't given up when it is there again.
      assert.deepEqual(await borrowedCopies(workdir), [ID]);
      await rename(path.join(root, "elsewhere"), copy);
      if (remote !== "answers") assert.equal(git(aside, "log", "--format=%s").split("\n")[0], "mine", "with the copy it is whole again");
    });
  }
});

test("borrowing from anywhere else is refused as before", async (t) => {
  const { root, copies, copy, clone, alternates, workdir, open } = await setup(t);
  const { tool } = await open();
  await tool("clone_repository");
  const other = path.join(copies, OTHER, "repository.git");
  await mkdir(path.dirname(other), { recursive: true });
  git(root, "clone", "-q", "--bare", copy, other);
  const objects = (dir: string) => path.join(dir, "objects").replaceAll("\\", "/");
  for (const [text, clean] of [
    [`${objects(path.join(root, "web.git"))}\n`, false],
    [`${objects(copy)}\n${objects(path.join(root, "web.git"))}\n`, false],
    [`${objects(copy)}/../../../../web.git/objects\n`, false],
    ["\n", false],
    // Another repository's copy: nothing to fear, but not what this clone is of.
    [`${objects(other)}\n`, true],
  ] as const) {
    await writeFile(alternates, text);
    const pushed = await tool("push_repository");
    assert.ok(pushed.isError && /alternates/.test(pushed.text), `${text} → ${pushed.text}`);
    if (!clean) assert.equal((await workspaceState(workdir, ["web"])).clean, false, text);
  }
});

test("which copies a directory borrows from: also of clones an agent made, moved or put into another", async (t) => {
  const { workdir, clone, copies, open } = await setup(t);
  await (await open()).tool("clone_repository");
  git(workdir, "clone", "-q", "--bare", "./web", "mirror.git");
  await mkdir(path.join(workdir, "a/b"), { recursive: true });
  await rename(clone, path.join(workdir, "a/b/moved"));
  assert.deepEqual(await borrowedCopies(workdir), [ID]);
  await rm(path.join(workdir, "a"), { recursive: true });
  assert.deepEqual(await borrowedCopies(workdir), [ID], "the bare one");
  await rm(path.join(workdir, "mirror.git"), { recursive: true });
  assert.deepEqual(await borrowedCopies(workdir), []);
  assert.equal(await borrowedCopies(workdir, -1), undefined, "no time: not known");
  assert.equal(await borrowedCopies(path.join(workdir, "nowhere")), undefined);

  assert.equal(copyOf("../x"), null);
  assert.equal(copyOf(undefined), null);
  assert.equal(copyWithObjects(path.join(copies, ID, "repository.git/objects/../../x")), null);
  assert.equal(copyWithObjects(path.join(copies, "..", ID, "repository.git/objects")), null);
});
