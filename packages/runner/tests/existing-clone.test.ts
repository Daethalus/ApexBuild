// The next run of a session in a working directory that still has its clones:
// they come up to date, and nothing that exists only there is lost.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";

import type { Backend } from "../src/backend.ts";
import { GitWorkspace } from "../src/git/workspace.ts";
import { workdirNote } from "../src/workdir.ts";
import { workspaceState } from "../src/workspace-state.ts";

const WORK = "apex/1234abcd";

before(() => {
  process.env.APEX_GIT_ALLOWED_PROTOCOLS = "https,file";
});
after(() => {
  delete process.env.APEX_GIT_ALLOWED_PROTOCOLS;
});

function git(cwd: string, ...args: string[]): string {
  const as = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
  return execFileSync("git", [...as, ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

/** A remote with the session's branch, somebody else's clone of it, and the clone the last run left. */
async function setup(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "apex-existing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, "web.git");
  const other = path.join(root, "other");
  const workdir = path.join(root, "work");
  const web = path.join(workdir, "web");
  mkdirSync(workdir);
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(root, "clone", "-q", bare, other);
  git(other, "checkout", "-q", "-B", "main");
  const url = `file://${bare}`;
  /** Somebody commits and pushes a file. */
  const push = (branch: string, name: string, text = name, ...options: string[]) => {
    git(other, "checkout", "-q", branch);
    writeFileSync(path.join(other, name), text);
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", name);
    git(other, "push", "-q", ...options, "origin", branch);
  };
  writeFileSync(path.join(other, "hello"), "hello");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "first");
  git(other, "push", "-q", "origin", "main");
  git(other, "checkout", "-q", "-b", WORK);
  push(WORK, "one");

  let offline = false;
  const backend = {
    gitAccess: async () => ({
      ok: true,
      repository: { name: "web", url, defaultBranch: "main" },
      auth: null,
    }),
    reportGitState: async () => true,
  } as unknown as Backend;
  /** The session's folders, as the last run saw them. */
  let folders: string[] = [];
  /** One run: restore, and what the agent is told. */
  const run = async (finalize = false) => {
    if (offline) git(root, "config", "--file", path.join(bare, "config"), "core.repositoryformatversion", "99");
    const workspace = await GitWorkspace.create({
      workdir,
      runId: "run-1",
      agentName: "T",
      git: {
        workBranch: WORK,
        author: { name: "T", email: "t@example.com" },
        restore: [{ repository: "web", branch: WORK, baseBranch: "main" }],
      },
      backend,
    });
    await workspace.restore(AbortSignal.timeout(60_000));
    if (finalize) await workspace.finalize();
    folders = await workspace.folders();
    await workspace.close();
    return workspace.environmentNote();
  };
  assert.equal(await run(), "", "the first run clones");
  const branch = () => git(web, "rev-parse", "--abbrev-ref", "HEAD");
  const files = () => readdirSync(web).filter((name) => name !== ".git").sort();
  const write = (name: string, text = "mine") => writeFileSync(path.join(web, name), text);
  const state = () => workspaceState(workdir, folders);
  return { root, bare, other, workdir, web, push, run, state, branch, files, write, goOffline: () => (offline = true) };
}

test("a clean clone follows the remote: new commits, a rewritten branch, a deleted one", async (t) => {
  const { push, run, files, other, bare, web, branch } = await setup(t);
  mkdirSync(path.join(web, "node_modules"));
  writeFileSync(path.join(web, ".git/info/exclude"), "node_modules\n");
  push(WORK, "two");
  push("main", "main-two");
  assert.equal(await run(), "");
  assert.deepEqual(files(), ["hello", "node_modules", "one", "two"], "what git ignores stays");
  assert.equal(git(web, "rev-parse", "main"), git(bare, "rev-parse", "main"), "main can be compared with");

  git(other, "checkout", "-q", WORK);
  git(other, "reset", "-q", "--hard", "HEAD~2");
  push(WORK, "rewritten", "x", "--force");
  assert.equal(await run(), "");
  assert.deepEqual(files(), ["hello", "node_modules", "rewritten"]);

  git(bare, "branch", "-D", WORK);
  assert.equal(await run(), "");
  assert.deepEqual(files(), ["hello", "main-two", "node_modules"], "merged and deleted: from its base again");
  assert.equal(branch(), WORK);
});

test("uncommitted changes and unpushed commits stay, and the agent hears of them", async (t) => {
  const { push, run, state, files, write, web } = await setup(t);
  write("draft");
  write("hello", "changed");
  push(WORK, "two");
  assert.match(await run(), /\.\/web is there from this session's last run\. It has 2 uncommitted changes on apex\/1234abcd\.$/);
  assert.deepEqual(files(), ["draft", "hello", "one", "two"], "the remote's commit came in beside them");
  assert.equal(readFileSync(path.join(web, "hello"), "utf8"), "changed");

  // One that touches the same file can't.
  push(WORK, "hello", "theirs");
  assert.match(await run(), /2 uncommitted changes.* The remote branch has 1 commit it doesn't have: merge or rebase/);
  assert.equal(readFileSync(path.join(web, "hello"), "utf8"), "changed");

  git(web, "add", "-A");
  git(web, "commit", "-q", "-m", "local");
  const head = git(web, "rev-parse", "HEAD");
  assert.match(await run(), /1 commit that weren't pushed.*The remote branch has 1 commit/);
  assert.equal(git(web, "rev-parse", "HEAD"), head);
  assert.equal((await state()).dirty?.[0].kind, "unpushed");
  await run(true);
  assert.equal((await state()).clean, false, "the remote has a commit it doesn't, so it couldn't be pushed");
});

test("commits of a branch that was deleted on the remote stay when they were never pushed", async (t) => {
  const { run, write, web, bare } = await setup(t);
  write("local");
  git(web, "add", "-A");
  git(web, "commit", "-q", "-m", "local");
  git(bare, "branch", "-D", WORK);
  assert.match(await run(true), /1 commit that weren't pushed/);
  assert.equal(git(bare, "log", "-1", "--format=%s", WORK), "local", "and the run's end pushes them");
});

test("another branch: left when there is work on it, otherwise back to the session's", async (t) => {
  const { run, write, web, branch } = await setup(t);
  git(web, "checkout", "-q", "-b", "side");
  write("draft");
  assert.match(await run(), /It is on side with 1 uncommitted change, not on apex\/1234abcd/);
  assert.equal(branch(), "side");
  git(web, "add", "-A");
  git(web, "commit", "-q", "-m", "side work");
  assert.equal(await run(), "");
  assert.equal(branch(), WORK);
  assert.equal(git(web, "log", "-1", "--format=%s", "side"), "side work");

  git(web, "checkout", "-q", "--detach");
  write("lost");
  git(web, "add", "-A");
  git(web, "commit", "-q", "-m", "on no branch");
  assert.match(await run(), /on no branch \(HEAD is detached\) with 1 commit on no branch/);
  assert.equal(git(web, "log", "-1", "--format=%s"), "on no branch");
});

test("a merge in progress and locks of a killed git", async (t) => {
  const { push, run, web, write } = await setup(t);
  writeFileSync(path.join(web, ".git/index.lock"), "");
  writeFileSync(path.join(web, `.git/refs/heads/${WORK}.lock`), "");
  push(WORK, "two");
  assert.equal(await run(), "");
  assert.ok(existsSync(path.join(web, "two")));

  write("hello", "mine");
  git(web, "commit", "-q", "-am", "mine");
  push(WORK, "hello", "theirs");
  git(web, "fetch", "-q");
  assert.throws(() => git(web, "merge", `origin/${WORK}`));
  assert.match(await run(), /A merge, rebase or similar is still in progress on apex\/1234abcd/);
  assert.ok(existsSync(path.join(web, ".git/MERGE_HEAD")));
});

test("half a clone never counts as deleted files", async (t) => {
  const { run, web, files, workdir, bare } = await setup(t);
  // Killed before, or in, its first checkout.
  for (const left of [[], ["hello"]]) {
    rmSync(web, { recursive: true });
    git(workdir, "clone", "-q", "--no-checkout", "--branch", WORK, `file://${bare}`, "web");
    for (const name of left) writeFileSync(path.join(web, name), "hello");
    rmSync(path.join(web, ".git/index"), { force: true });
    assert.equal(await run(true), "");
    assert.deepEqual(files(), ["hello", "one"]);
    assert.equal(git(bare, "log", "-1", "--format=%s", WORK), "one", "no deletion was pushed");
  }
  mkdirSync(path.join(workdir, ".apex-clone-abc123/web"), { recursive: true });
  await run();
  assert.deepEqual(readdirSync(workdir), ["web"], "clones that never got their name are removed");
});

test("what is no usable clone is moved aside, not deleted, and cloned again", async (t) => {
  const { run, state, web, files, workdir, write } = await setup(t);
  assert.deepEqual(await state(), { clean: true });
  write("draft");
  rmSync(path.join(web, ".git/objects"), { recursive: true });
  assert.match(await run(), /moved to \.\/web\.old and the repository is cloned again\. Nothing in it was deleted/);
  assert.deepEqual(files(), ["hello", "one"]);
  assert.ok(existsSync(path.join(workdir, "web.old/draft")));
  assert.equal((await state()).clean, false, "what was moved aside may have work in it");

  rmSync(web, { recursive: true });
  mkdirSync(web);
  write("notes");
  assert.match(await run(), /moved to \.\/web\.old-2/);
  assert.ok(existsSync(path.join(workdir, "web.old-2/notes")));
});

test("a clone with settings that could run code is left alone, and the agent hears why", async (t) => {
  const { run, state, web, write, workdir } = await setup(t);
  git(web, "config", "core.sshCommand", "touch /tmp/x");
  write("draft");
  assert.match(await run(true), /wasn't updated and can't be pushed as it is: .*core\.sshcommand\. Remove them/);
  assert.ok(existsSync(path.join(web, "draft")));
  assert.deepEqual(readdirSync(workdir), ["web"]);
  assert.equal((await state()).clean, false);
});

test("a clone with husky's hooks path goes on: updated and pushed, and none of its hooks runs here", async (t) => {
  const { run, web, write, workdir, push, bare } = await setup(t);
  const hooks = path.join(web, ".husky/_");
  mkdirSync(hooks, { recursive: true });
  const seen = path.join(workdir, "..", "hook-ran");
  for (const name of ["pre-commit", "commit-msg", "post-commit", "post-checkout", "post-merge", "pre-push", "reference-transaction", "post-index-change"]) {
    writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> '${seen}'\n`, { mode: 0o755 });
  }
  git(web, "config", "core.hooksPath", ".husky/_");
  write("draft");
  push(WORK, "two");
  const note = await run(true);
  assert.doesNotMatch(note, /can't be pushed/);
  assert.ok(existsSync(path.join(web, "two")), "what others pushed is here");
  assert.match(git(bare, "ls-tree", "-r", "--name-only", WORK), /draft/);
  assert.ok(!existsSync(seen), "the runner's git ran a hook");
  git(web, "commit", "--allow-empty", "-m", "by the agent");
  assert.ok(existsSync(seen), "the agent's own git does");
});

test("a remote that can't be reached leaves the clone usable", async (t) => {
  const { run, files, goOffline } = await setup(t);
  goOffline();
  assert.match(await run(), /couldn't be updated from the remote, so it may be behind/);
  assert.deepEqual(files(), ["hello", "one"]);
});

test("the agent is told whether the files of earlier runs are there", () => {
  const history = [
    { id: "1", role: "user", versions: ["Hi"] },
    { id: "2", role: "assistant", versions: ["Hello"] },
  ] as unknown as Parameters<typeof workdirNote>[1];
  assert.match(workdirNote(true, history), /still has the files/);
  assert.match(workdirNote(true, history, true), /from an older run/);
  assert.match(workdirNote(false, history, true), /set up anew/);
  assert.match(workdirNote(false, history), /set up anew/);
  assert.equal(workdirNote(false, history.slice(0, 1)), "", "a session's first run");
});
