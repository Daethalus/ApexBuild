// New clones that start from the folder which the workspace's image has ready,
// with real git: what stays as the image made it, what git writes, and what
// never gets into a commit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test, type TestContext } from "node:test";

import type { GitAssignment } from "@apex/protocol/runner";

import type { Backend } from "../src/backend.ts";
import { GitWorkspace } from "../src/git/workspace.ts";
import { workspaceState } from "../src/workspace-state.ts";

const ID = "0d8f3b52-6a53-4b8e-9d0f-0123456789ab";
const WORK = "apex/1234abcd";
const PLACES = ["APEX_PREPARED_WORKSPACE", "APEX_REPOSITORY_COPIES"];
const forget = () => PLACES.forEach((name) => delete process.env[name]);

before(() => {
  process.env.APEX_GIT_ALLOWED_PROTOCOLS = "https,file";
});
beforeEach(forget);
after(forget);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();

const fileUrl = (dir: string) => `file://${dir.replaceAll("\\", "/")}`;
/** To the nanosecond, as build tools compare them. */
const timeOf = async (file: string) => (await stat(file, { bigint: true })).mtimeNs;

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "apex-prepared-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const [bare, seed, image, workdir] = ["web.git", "seed", "image", "work"].map((name) => path.join(root, name));
  for (const dir of [seed, image, workdir]) await mkdir(dir);
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(seed, "init", "-q", "-b", "main");
  const url = fileUrl(bare);
  git(seed, "remote", "add", "origin", url);
  /** Null deletes a file. */
  const commit = async (files: Record<string, string | null>, branch = "main") => {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(seed, name);
      await mkdir(path.dirname(file), { recursive: true });
      if (text === null) await rm(file);
      else await writeFile(file, text);
    }
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "x");
    git(seed, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    return git(seed, "rev-parse", "--short=7", "HEAD");
  };
  const first = await commit({ "a.txt": "a\n", "src/b.txt": "b\n", "src/gone.txt": "gone\n", "run.sh": "#!/bin/sh\n" });

  /** What an image's Dockerfile does: the worker's clone, a build in it, and off to its place. */
  const prepare = async (output: Record<string, string> = { "build/web.o": "object\n" }) => {
    const folder = path.join(image, "web");
    await rm(folder, { recursive: true, force: true });
    git(root, "clone", "-q", "--depth=1", "--single-branch", "--no-tags", "--template=", url, folder);
    for (const [name, text] of Object.entries(output)) {
      await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
      await writeFile(path.join(folder, name), text);
    }
    // Some time ago.
    for (const name of await readdir(folder, { recursive: true })) {
      if (!name.startsWith(".git")) await utimes(path.join(folder, name), 1_700_000_000.123, 1_700_000_000.123);
    }
    process.env.APEX_PREPARED_WORKSPACE = image;
    return folder;
  };

  const logs: string[] = [];
  const steps: string[] = [];
  const open = async (restore: GitAssignment["restore"] = []) => {
    const backend = {
      gitAccess: async () => ({ ok: true, repository: { id: ID, name: "web", url, defaultBranch: "main" }, auth: null }),
      reportGitState: async () => true,
    } as unknown as Backend;
    const workspace = await GitWorkspace.create({
      workdir, runId: "run-1", agentName: "Tester", backend,
      log: (...args) => logs.push(args.join(" ")), onStep: (step) => steps.push(step),
      git: { workBranch: WORK, author: { name: "T", email: "t@example.com" }, restore },
    });
    t.after(() => workspace.close());
    await workspace.restore(new AbortController().signal);
    const tool = (name: string, input = {}) =>
      workspace.tools().find((each) => each.name === name)!.execute({ repository: "web", ...input }, new AbortController().signal);
    return { workspace, tool };
  };
  return { root, bare, seed, url, image, workdir, clone: path.join(workdir, "web"), logs, steps, first, commit, prepare, open };
}

describe("a repository the image has ready", { skip: process.platform === "win32" && "images are Linux" }, () => {
  test("stays as it was built; git writes what changed since, and none of the output is committed", async (t) => {
    const { bare, workdir, clone, first, commit, prepare, open, steps } = await setup(t);
    const folder = await prepare({ "build/web.o": "object\n", "node_modules/x/index.js": "x\n", "[odd] name*": "odd\n" });
    await commit({ "src/b.txt": "changed\n", "src/gone.txt": null, "src/new.txt": "new\n" });
    const { tool, workspace } = await open();
    const { text, isError } = await tool("clone_repository");
    assert.equal(isError, false, text);
    assert.match(text, new RegExp(`^Cloned web into ./web on ${WORK}, from main\\. It started from the folder .* at commit ${first}:`));
    assert.match(text, /doesn't ignore \[odd\] name\*, build\/, node_modules\/, which/);
    assert.ok(steps.includes("Copying web from the workspace's image"));

    for (const name of ["a.txt", "run.sh", "build/web.o", "node_modules/x/index.js"]) {
      assert.equal(await timeOf(path.join(clone, name)), await timeOf(path.join(folder, name)), name);
    }
    assert.ok((await timeOf(path.join(clone, "src/b.txt"))) > (await timeOf(path.join(clone, "build/web.o"))));
    assert.equal(await readFile(path.join(clone, "src/b.txt"), "utf8"), "changed\n");
    assert.deepEqual((await readdir(path.join(clone, "src"))).sort(), ["b.txt", "new.txt"]);
    assert.equal(git(clone, "status", "--porcelain"), "");
    assert.equal(git(clone, "rev-parse", "--is-shallow-repository"), "false", "the history is the new clone's");
    assert.deepEqual(await workspaceState(workdir, ["web"]), { clean: true });

    await writeFile(path.join(clone, "mine.txt"), "mine\n");
    await writeFile(path.join(clone, "build/web.o"), "newer\n");
    assert.match((await tool("push_repository", { message: "more" })).text, /Pushed 1 commit/);
    await writeFile(path.join(clone, "left.txt"), "left\n");
    await workspace.finalize();
    assert.deepEqual(git(bare, "ls-tree", "-r", "--name-only", WORK).split("\n"), ["a.txt", "left.txt", "mine.txt", "run.sh", "src/b.txt", "src/new.txt"]);
    assert.equal(await readFile(path.join(folder, "build/web.o"), "utf8"), "object\n", "the image's own stays");
  });

  test("on the branch that was asked for, also one that is older than the image", async (t) => {
    const { clone, commit, prepare, open, seed } = await setup(t);
    await commit({ "a.txt": "theirs\n" }, "old");
    git(seed, "reset", "-q", "--hard", "HEAD~1");
    await commit({ "later.txt": "later\n" });
    const folder = await prepare();
    await (await open()).tool("clone_repository", { branch: "old" });
    assert.equal(git(clone, "symbolic-ref", "--short", "HEAD"), "old");
    assert.equal(git(clone, "rev-parse", "HEAD"), git(clone, "rev-parse", "origin/old"));
    assert.equal(git(clone, "status", "--porcelain"), "");
    assert.equal(await readFile(path.join(clone, "a.txt"), "utf8"), "theirs\n");
    assert.ok(!existsSync(path.join(clone, "later.txt")));
    assert.equal(await timeOf(path.join(clone, "src/b.txt")), await timeOf(path.join(folder, "src/b.txt")));
  });

  test("restored after its files were deleted, with the worker's copy: both help, and the agent is told", async (t) => {
    const { root, clone, commit, prepare, open, url } = await setup(t);
    const copies = path.join(root, "copies");
    await mkdir(path.join(copies, ID), { recursive: true });
    git(root, "clone", "-q", "--bare", url, path.join(copies, ID, "repository.git"));
    process.env.APEX_REPOSITORY_COPIES = copies;
    await commit({ "mine.txt": "mine\n" }, WORK);
    await prepare();
    const restore = [{ repository: "web", branch: WORK, baseBranch: "main" }];
    const { workspace } = await open(restore);
    assert.match(workspace.environmentNote(), /^\.\/web is a new clone\. It started from the folder/);
    assert.ok(existsSync(path.join(clone, ".git/objects/info/alternates")));
    assert.ok(existsSync(path.join(clone, "build/web.o")) && existsSync(path.join(clone, "mine.txt")));
    // The next run finds the files, and leaves them and the image alone.
    await writeFile(path.join(clone, "build/web.o"), "newer\n");
    assert.equal((await open(restore)).workspace.environmentNote(), "");
    assert.equal(await readFile(path.join(clone, "build/web.o"), "utf8"), "newer\n");
  });

  test("changed by the build, or executable since Docker built it on Windows: as in the repository", async (t) => {
    const { clone, prepare, open } = await setup(t);
    const folder = await prepare();
    for (const name of ["a.txt", "src/b.txt"]) await chmod(path.join(folder, name), 0o755);
    await writeFile(path.join(folder, "run.sh"), "patched\n");
    await rm(path.join(folder, "src/gone.txt"));
    await (await open()).tool("clone_repository");
    assert.equal(git(clone, "status", "--porcelain"), "");
    assert.equal((await stat(path.join(clone, "a.txt"))).mode & 0o111, 0);
    assert.equal(await timeOf(path.join(clone, "a.txt")), await timeOf(path.join(folder, "a.txt")));
    assert.equal(await readFile(path.join(clone, "run.sh"), "utf8"), "#!/bin/sh\n");
    assert.ok(existsSync(path.join(clone, "src/gone.txt")));
  });

  test("Git LFS: its files are only pointers in the image, and come with the checkout", async (t) => {
    const { root, clone, commit, prepare, open } = await setup(t);
    const { HOME, PATH } = process.env;
    t.after(() => void Object.assign(process.env, { HOME, PATH }));
    // Without the machine's own settings: GitHub's has the real one there, which would go
    // before the stand-in below. The runner passes no GIT_… on, so git itself is told.
    const bin = path.join(root, "bin");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await mkdir(bin);
    await writeFile(path.join(bin, "git"), `#!/bin/sh\nGIT_CONFIG_NOSYSTEM=1 exec "${real}" "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
    const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 5\n";
    await commit({ ".gitattributes": "*.bin filter=lfs\n", "big.bin": pointer, "also.bin": pointer, "not.txt": pointer });
    const folder = await prepare();
    // A stand-in for git-lfs, as an image has it installed.
    const config = path.join(root, ".gitconfig");
    const pointerFile = path.join(root, "pointer");
    await writeFile(pointerFile, pointer);
    git(root, "config", "--file", config, "filter.lfs.smudge", "echo downloaded");
    git(root, "config", "--file", config, "filter.lfs.clean", `cat "${pointerFile}"`);
    process.env.HOME = root;
    // One that the build downloaded itself, as `git lfs pull` does.
    await writeFile(path.join(folder, "also.bin"), "from the build\n");
    git(folder, "add", "also.bin");
    assert.equal(git(folder, "diff", "--cached", "--name-only"), "");
    await (await open()).tool("clone_repository");
    assert.equal(await readFile(path.join(clone, "big.bin"), "utf8"), "downloaded\n");
    assert.equal(await readFile(path.join(clone, "also.bin"), "utf8"), "from the build\n");
    assert.equal(await readFile(path.join(clone, "not.txt"), "utf8"), pointer);
    assert.equal(git(clone, "status", "--porcelain"), "");
  });

  test("submodules: filled ones stay as files, and those that changed are empty", async (t) => {
    const { root, seed, clone, workdir, commit, prepare, open } = await setup(t);
    const library = path.join(root, "library");
    await mkdir(library);
    git(library, "init", "-q", "-b", "main");
    await writeFile(path.join(library, "lib.txt"), "one\n");
    git(library, "add", "-A");
    git(library, "commit", "-q", "-m", "one");
    for (const name of ["same", "changed", "dropped"]) git(seed, "submodule", "--quiet", "add", fileUrl(library), `third/${name}`);
    await commit({});
    const folder = await prepare();
    git(folder, "submodule", "--quiet", "update", "--init");
    await writeFile(path.join(library, "lib.txt"), "two\n");
    git(library, "commit", "-q", "-am", "two");
    git(path.join(seed, "third/changed"), "pull", "-q", "origin", "main");
    git(seed, "rm", "-q", "-f", "third/dropped");
    await commit({});

    const { tool, workspace } = await open();
    const { text } = await tool("clone_repository");
    assert.match(text, /started from the folder/);
    assert.match(text, /Changed since, so empty now: the submodule third\/changed\.$/);
    assert.deepEqual(await readdir(path.join(clone, "third/same")), ["lib.txt"]);
    assert.deepEqual(await readdir(path.join(clone, "third/changed")), []);
    assert.deepEqual((await readdir(path.join(clone, "third"))).sort(), ["changed", "same"]);
    assert.equal(git(clone, "status", "--porcelain"), "");
    assert.deepEqual(await workspaceState(workdir, ["web"]), { clean: true });
    assert.match((await tool("fetch_repository")).text, /up to date/);
    await workspace.finalize();
    assert.equal(git(clone, "log", "--oneline", "origin/main..").trim(), "", "nothing to commit");
  });

  test("one that can't be used costs nothing but the note", async (t) => {
    const { clone, prepare, open, workdir, logs } = await setup(t);
    const folder = await prepare();
    const ordinary = async (why: RegExp) => {
      await rm(clone, { recursive: true, force: true });
      const { text, isError } = await (await open()).tool("clone_repository");
      assert.equal(isError, false, text);
      assert.match(text, why);
      assert.match(text, /So this is an ordinary clone/);
      assert.deepEqual((await readdir(clone)).sort(), [".git", "a.txt", "run.sh", "src"]);
      assert.equal(git(clone, "status", "--porcelain"), "");
      assert.deepEqual(await readdir(workdir), ["web"]);
    };
    await writeFile(path.join(folder, ".git/index"), "nonsense");
    await ordinary(/couldn't be used: .*index/);
    await rename(path.join(folder, ".git"), path.join(folder, "..", "git"));
    await ordinary(/couldn't be used: it has no \.git \(a \.dockerignore may leave it out\)/);
    assert.ok(logs.some((line) => /Couldn't use the image's folder for web/.test(line)));

    // Another repository's, or none: nobody needs to hear of it.
    await rename(folder, path.join(folder, "..", "other"));
    await rm(clone, { recursive: true, force: true });
    assert.equal((await (await open()).tool("clone_repository")).text, `Cloned web into ./web on ${WORK}, from main.`);
  });
});
