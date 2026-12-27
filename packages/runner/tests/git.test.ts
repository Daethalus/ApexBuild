// Real-git tests for the runner's git workspace: clone, fetch, push, restore,
// finalize, and the checks that keep a planted clone from running code.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

import { credentialEnvNames } from "@apex/agent/confine";
import { GitError } from "@apex/git";
import type { GitAccessRequest, GitAccessResponse, GitStateReport } from "@apex/protocol/git";
import type { GitAssignment } from "@apex/protocol/runner";

import type { Backend } from "../src/backend.ts";
import { GitWorkspace, prepareAgentGitEnvironment, pushFailure } from "../src/git/workspace.ts";

const exec = promisify(execFile);
const roots: string[] = [];
const WORK = "apex/1234abcd";

async function tempDir(prefix: string) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, windowsHide: true, encoding: "utf8" });
  return stdout;
}

/** Git may check files out with CRLF on Windows; compare the content, not the endings. */
const text = (value: string) => value.replace(/\r\n/g, "\n");
const read = (file: string) => readFile(file, "utf8").then(text);
const show = (bare: string, ref: string) => git(bare, ["show", ref]).then(text);

async function createOrigin() {
  const root = await tempDir("apex-runner-git-");
  const bare = path.join(root, "web.git");
  await git(root, ["init", "--bare", "-b", "main", bare]);
  await git(bare, ["config", "uploadpack.allowFilter", "true"]);
  const seed = path.join(root, "seed");
  await mkdir(seed);
  await git(seed, ["init", "-b", "main"]);
  await git(seed, ["config", "user.name", "Seed"]);
  await git(seed, ["config", "user.email", "seed@example.com"]);
  await writeFile(path.join(seed, "hello.txt"), "hello\n");
  await git(seed, ["add", "-A"]);
  await git(seed, ["commit", "-m", "first"]);
  await git(seed, ["remote", "add", "origin", `file://${bare}`]);
  await git(seed, ["push", "origin", "main"]);
  return { root, bare, seed, url: `file://${bare}` };
}

function fakeBackend(url: string, defaultBranch = "main") {
  const reports: GitStateReport[] = [];
  const backend = {
    async gitAccess(request: GitAccessRequest): Promise<GitAccessResponse> {
      if (request.repository !== "web") {
        return { ok: false, error: `There's no repository named "${request.repository}".` };
      }
      return {
        ok: true,
        repository: { name: "web", url, defaultBranch },
        auth: null,
      };
    },
    async reportGitState(report: GitStateReport) {
      reports.push(report);
      return true;
    },
  };
  return { backend: backend as unknown as Backend, reports };
}

const assignment = (restore: GitAssignment["restore"] = []): GitAssignment => ({
  workBranch: WORK,
  author: { name: "Tester (ApexBuild)", email: "agents@apexbuild.invalid" },
  restore,
});

async function workspace(
  workdir: string,
  url: string,
  restore: GitAssignment["restore"] = [],
  defaultBranch = "main"
) {
  const { backend, reports } = fakeBackend(url, defaultBranch);
  const gitWorkspace = await GitWorkspace.create({
    workdir,
    runId: "run-test-1",
    agentName: "Tester",
    git: assignment(restore),
    backend,
  });
  return { gitWorkspace, reports };
}

function tool(gitWorkspace: GitWorkspace, name: string) {
  const found = gitWorkspace.tools().find((candidate) => candidate.name === name);
  assert.ok(found, `${name} is offered`);
  return found;
}

before(() => {
  process.env.APEX_GIT_ALLOWED_PROTOCOLS = "https,file";
});

after(async () => {
  delete process.env.APEX_GIT_ALLOWED_PROTOCOLS;
  await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })));
});

test("the settings for git in the agent's shell reach guarded commands whole, and no others do", () => {
  // Somebody's own, as a process that starts the runner may pass them on.
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "color.ui",
    GIT_CONFIG_VALUE_0: "never",
    GIT_CONFIG_KEY_1: "http.https://git.example/.extraHeader",
    GIT_CONFIG_VALUE_1: "Authorization: secret",
  });
  prepareAgentGitEnvironment();
  const names = Object.keys(process.env).filter((name) => /^GIT_CONFIG_(COUNT|KEY|VALUE)/.test(name));
  assert.deepEqual(names.sort(), ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]);
  const hidden = credentialEnvNames();
  assert.deepEqual(names.filter((name) => hidden.includes(name)), []);
});

test("clone_repository creates the session branch and push_repository pushes it", async () => {
  const origin = await createOrigin();
  const workdir = await tempDir("apex-runner-work-");
  const { gitWorkspace, reports } = await workspace(workdir, origin.url);
  try {
    const cloned = await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(cloned.isError, false, cloned.text);
    assert.match(cloned.text, new RegExp(`on ${WORK}`));
    assert.equal(await read(path.join(workdir, "web", "hello.txt")), "hello\n");

    await writeFile(path.join(workdir, "web", "hello.txt"), "hello from the agent\n");
    const pushed = await tool(gitWorkspace, "push_repository").execute(
      { repository: "web", message: "Update hello" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(pushed.isError, false, pushed.text);
    assert.match(pushed.text, new RegExp(`Pushed 1 commit to ${WORK}`));
    assert.equal(
      await git(origin.bare, ["show", `${WORK}:hello.txt`]),
      "hello from the agent\n"
    );
    assert.ok(reports.some((r) => r.repositories.some((repo) => repo.pushedSha)));

    // The default branch is never pushed.
    await git(path.join(workdir, "web"), ["checkout", "main"]);
    await writeFile(path.join(workdir, "web", "hello.txt"), "main change\n");
    const refused = await tool(gitWorkspace, "push_repository").execute(
      { repository: "web" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(refused.isError, true);
    assert.match(refused.text, /doesn't push main/);
  } finally {
    await gitWorkspace.close();
  }
});

test("clone_repository checks out an existing branch or starts one from `from`", async () => {
  const origin = await createOrigin();
  await git(origin.seed, ["push", "origin", "main:feature"]);
  const workdir = await tempDir("apex-runner-work-");
  const { gitWorkspace } = await workspace(workdir, origin.url);
  try {
    const existing = await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web", branch: "feature" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(existing.isError, false, existing.text);
    assert.equal(
      (await git(path.join(workdir, "web"), ["rev-parse", "--abbrev-ref", "HEAD"])).trim(),
      "feature"
    );

    const fresh = await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web", branch: "topic", from: "main" },
      AbortSignal.timeout(60_000)
    );
    // The repository is already cloned in this run: state only, no change.
    assert.equal(fresh.isError, false, fresh.text);
    assert.match(fresh.text, /already cloned on feature/);

    // A fresh run's clone creates the new branch from `from`.
    const next = await tempDir("apex-runner-work-");
    const second = await workspace(next, origin.url);
    try {
      const created = await tool(second.gitWorkspace, "clone_repository").execute(
        { repository: "web", branch: "topic", from: "main" },
        AbortSignal.timeout(60_000)
      );
      assert.equal(created.isError, false, created.text);
      assert.equal(
        (await git(path.join(next, "web"), ["rev-parse", "--abbrev-ref", "HEAD"])).trim(),
        "topic"
      );
      assert.equal(await read(path.join(next, "web", "hello.txt")), "hello\n");
    } finally {
      await second.gitWorkspace.close();
    }
  } finally {
    await gitWorkspace.close();
  }
});

test("a default branch the host doesn't have starts from the remote's HEAD", async () => {
  const origin = await createOrigin();
  const workdir = await tempDir("apex-runner-work-");
  // The settings allow a branch the host doesn't have (a typo, or one renamed
  // since). A clone still starts from real code, not an empty history.
  const { gitWorkspace } = await workspace(workdir, origin.url, [], "develp");
  try {
    const cloned = await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(cloned.isError, false, cloned.text);
    const dir = path.join(workdir, "web");
    assert.equal(
      (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(),
      WORK
    );
    assert.equal(await read(path.join(dir, "hello.txt")), "hello\n");
    assert.equal((await git(dir, ["rev-list", "--count", "HEAD"])).trim(), "1");
    assert.equal(
      (await git(dir, ["rev-parse", "HEAD"])).trim(),
      (await git(origin.bare, ["rev-parse", "main"])).trim()
    );
  } finally {
    await gitWorkspace.close();
  }
});

test("a non-fast-forward push is refused and never forced", async () => {
  const origin = await createOrigin();
  const workdir = await tempDir("apex-runner-work-");
  const { gitWorkspace } = await workspace(workdir, origin.url);
  const other = path.join(origin.root, "other");
  try {
    await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web" },
      AbortSignal.timeout(60_000)
    );
    await writeFile(path.join(workdir, "web", "hello.txt"), "ours\n");
    await tool(gitWorkspace, "push_repository").execute(
      { repository: "web", message: "ours" },
      AbortSignal.timeout(60_000)
    );

    await git(origin.root, ["clone", `file://${origin.bare}`, other]);
    await git(other, ["config", "user.name", "Other"]);
    await git(other, ["config", "user.email", "other@example.com"]);
    await git(other, ["checkout", WORK]);
    await writeFile(path.join(other, "hello.txt"), "theirs\n");
    await git(other, ["add", "-A"]);
    await git(other, ["commit", "-m", "theirs"]);
    await git(other, ["push", "origin", WORK]);

    await writeFile(path.join(workdir, "web", "hello.txt"), "ours again\n");
    const refused = await tool(gitWorkspace, "push_repository").execute(
      { repository: "web", message: "ours again" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(refused.isError, true);
    assert.match(refused.text, /remote branch has commits you don't have/);
    // The remote still ends with the other clone's commit.
    assert.equal(await git(origin.bare, ["show", `${WORK}:hello.txt`]), "theirs\n");
  } finally {
    await gitWorkspace.close();
  }
});

test("finalize commits leftovers, moves work off the default branch and pushes", async () => {
  const origin = await createOrigin();
  const workdir = await tempDir("apex-runner-work-");
  const { gitWorkspace } = await workspace(workdir, origin.url);
  try {
    await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web" },
      AbortSignal.timeout(60_000)
    );
    // Work on the default branch, as an agent might after `git switch main`.
    await git(path.join(workdir, "web"), ["checkout", "main"]);
    await writeFile(path.join(workdir, "web", "hello.txt"), "leftover\n");
    await gitWorkspace.finalize();
    const branch = (await git(origin.bare, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
    ]))
      .split(/\r?\n/)
      .find((ref) => ref.startsWith(WORK));
    assert.ok(branch, "finalize pushed a session branch");
    assert.equal(await show(origin.bare, `${branch}:hello.txt`), "leftover\n");

    assert.equal((await git(origin.bare, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), "main");
    assert.equal(await show(origin.bare, "main:hello.txt"), "hello\n");
  } finally {
    await gitWorkspace.close();
  }
});

test("restore checks out the session branch, and fetch reports changes", async () => {
  const origin = await createOrigin();
  const workdir = await tempDir("apex-runner-work-");
  const { gitWorkspace } = await workspace(workdir, origin.url);
  try {
    await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web" },
      AbortSignal.timeout(60_000)
    );
    await writeFile(path.join(workdir, "web", "hello.txt"), "turn one\n");
    await tool(gitWorkspace, "push_repository").execute(
      { repository: "web", message: "turn one" },
      AbortSignal.timeout(60_000)
    );
    await gitWorkspace.close();

    const next = await tempDir("apex-runner-next-");
    const restored = await workspace(next, origin.url, [
      { repository: "web", branch: WORK, baseBranch: "main" },
    ]);
    try {
      await restored.gitWorkspace.restore(AbortSignal.timeout(60_000));
      assert.equal(await read(path.join(next, "web", "hello.txt")), "turn one\n");
      assert.equal(
        (await git(path.join(next, "web"), ["rev-parse", "--abbrev-ref", "HEAD"])).trim(),
        WORK
      );

      // A commit from another clone is visible to fetch_repository.
      const other = path.join(origin.root, "other");
      await git(origin.root, ["clone", `file://${origin.bare}`, other]);
      await git(other, ["config", "user.name", "Other"]);
      await git(other, ["config", "user.email", "other@example.com"]);
      await git(other, ["checkout", WORK]);
      await writeFile(path.join(other, "new.txt"), "new\n");
      await git(other, ["add", "-A"]);
      await git(other, ["commit", "-m", "new"]);
      await git(other, ["push", "origin", WORK]);
      const fetched = await tool(restored.gitWorkspace, "fetch_repository").execute(
        { repository: "web" },
        AbortSignal.timeout(60_000)
      );
      assert.equal(fetched.isError, false, fetched.text);
      assert.match(fetched.text, /refs\/remotes\/origin/);
    } finally {
      await restored.gitWorkspace.close();
    }
  } finally {
    await gitWorkspace.close();
  }
});

test("a planted hook never runs, and config that could run code is refused", async () => {
  const origin = await createOrigin();
  const workdir = await tempDir("apex-runner-work-");
  const { gitWorkspace } = await workspace(workdir, origin.url);
  const marker = path.join(workdir, "hook-ran");
  try {
    await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web" },
      AbortSignal.timeout(60_000)
    );
    const dir = path.join(workdir, "web");
    await writeFile(
      path.join(dir, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\ntouch "${marker}"\n`,
      { mode: 0o755 }
    );
    await writeFile(path.join(dir, "hello.txt"), "hook test\n");
    const pushed = await tool(gitWorkspace, "push_repository").execute(
      { repository: "web", message: "hook test" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(pushed.isError, false, pushed.text);
    await assert.rejects(readFile(marker, "utf8"));

    await git(dir, ["config", "core.fsmonitor", "sh -c 'touch /tmp/pwned'"]);
    const refused = await tool(gitWorkspace, "push_repository").execute(
      { repository: "web", message: "again" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(refused.isError, true);
    assert.match(refused.text, /core\.fsmonitor/);
  } finally {
    await gitWorkspace.close();
  }
});

test("a push the remote refuses says why, not only that refs failed", async () => {
  const origin = await createOrigin();
  // Like GitHub refusing a workflow change: the reason is on the ref's
  // porcelain line (stdout), not on stderr.
  const hook = path.join(origin.bare, "hooks", "pre-receive");
  await writeFile(hook, "#!/bin/sh\necho 'workflow files are protected' >&2\nexit 1\n", { mode: 0o755 });
  const workdir = await tempDir("apex-runner-work-");
  const { gitWorkspace } = await workspace(workdir, origin.url);
  try {
    await tool(gitWorkspace, "clone_repository").execute(
      { repository: "web" },
      AbortSignal.timeout(60_000)
    );
    await mkdir(path.join(workdir, "web", ".github", "workflows"), { recursive: true });
    await writeFile(path.join(workdir, "web", ".github", "workflows", "ci.yml"), "on: push\n");
    const refused = await tool(gitWorkspace, "push_repository").execute(
      { repository: "web", message: "ci" },
      AbortSignal.timeout(60_000)
    );
    assert.equal(refused.isError, true);
    assert.match(refused.text, /\[remote rejected\] \(pre-receive hook declined\)/);
    assert.match(refused.text, /workflow files are protected/);
    assert.doesNotMatch(refused.text, /commits you don't have/);
  } finally {
    await gitWorkspace.close();
  }
});

test("GitHub's workflow refusals name the file and the setting to change", () => {
  const refused = (reason: string) =>
    new GitError(
      "error: failed to push some refs to 'https://github.com/acme/web'",
      1,
      "error: failed to push some refs to 'https://github.com/acme/web'",
      `To https://github.com/acme/web\n!\tHEAD:refs/heads/${WORK}\t[remote rejected] (${reason})\nDone\n`
    );

  const app = pushFailure(
    refused(
      "refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission"
    )
  );
  assert.match(app, /changes \.github\/workflows\/ci\.yml/);
  assert.match(app, /Agents may change workflow files/);

  const pat = pushFailure(
    refused(
      "refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope"
    )
  );
  assert.match(pat, /changes \.github\/workflows\/ci\.yml/);
  assert.match(pat, /Workflows: Read and write/);
  assert.doesNotMatch(pat, /Agents may change workflow files/);

  // A non-fast-forward is still the fetch-and-retry advice.
  const behind = new GitError(
    "error: failed to push some refs\nhint: Updates were rejected because the remote contains work",
    1,
    "",
    `!\tHEAD:refs/heads/${WORK}\t[rejected] (fetch first)\n`
  );
  assert.match(pushFailure(behind), /remote branch has commits you don't have/);
});
