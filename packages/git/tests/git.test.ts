// Unit tests for @apex/git: URL parsing, the safe git environment, redaction,
// web links and the clone safety check.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

import { checkClone, gitEnv, parseRepositoryUrl, redact, webLinks } from "../src/index.ts";
import { basicAuth } from "../src/url.ts";

const exec = promisify(execFile);
const roots: string[] = [];

async function tempDir(prefix: string) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]) {
  await exec("git", args, { cwd, windowsHide: true });
}

after(async () => {
  await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })));
});

test("parseRepositoryUrl accepts HTTPS and normalizes the host", () => {
  assert.deepEqual(parseRepositoryUrl("https://GitHub.com/acme/web.git/"), {
    url: "https://github.com/acme/web.git",
    origin: "https://github.com",
    host: "github.com",
    suggestedName: "web",
  });
  assert.equal(
    parseRepositoryUrl("https://gitlab.example.com/group/sub/project").suggestedName,
    "project"
  );
  assert.equal(
    parseRepositoryUrl("https://github.com/acme/UPPER_case.git").url,
    "https://github.com/acme/UPPER_case.git"
  );
});

test("parseRepositoryUrl rejects unsafe or unsupported URLs", () => {
  for (const input of [
    "git@github.com:acme/web.git",
    "ssh://git@github.com/acme/web.git",
    "ext::sh -c 'touch /tmp/pwned'",
    "file:///tmp/repo",
    "https://user:pass@github.com/acme/web",
    "https://github.com/acme/web?token=1",
    "https://github.com/acme/web#readme",
    "https://github.com",
  ]) {
    assert.throws(() => parseRepositoryUrl(input));
  }
  assert.equal(
    parseRepositoryUrl("file:///tmp/repo", ["https", "file"]).url,
    "file:///tmp/repo"
  );
});

test("gitEnv removes inherited git state and pins the safe config", () => {
  const token = "ghp_supersecret";
  const env = gitEnv(
    {
      auth: { origin: "https://github.com", username: "x-access-token", token },
      author: { name: "Agent (ApexBuild)", email: "agents@apexbuild.invalid" },
      hooksDir: "/tmp/hooks",
    },
    {
      PATH: "/bin",
      HOME: "/home/agent",
      GIT_DIR: "/somewhere/else",
      GIT_ASKPASS: "/tmp/askpass",
      GIT_CONFIG_COUNT: "99",
      SSH_ASKPASS: "/tmp/ssh-askpass",
      GCM_INTERACTIVE: "always",
      GCM_STORE: "plaintext",
      APEX_GIT_ALLOWED_PROTOCOLS: "https,file",
    }
  );
  assert.equal(env.PATH, "/bin");
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_ASKPASS, undefined);
  assert.equal(env.SSH_ASKPASS, undefined);
  assert.equal(env.GCM_STORE, undefined);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GCM_INTERACTIVE, "never");
  assert.equal(env.GIT_AUTHOR_EMAIL, "agents@apexbuild.invalid");
  assert.equal(env.GIT_COMMITTER_NAME, "Agent (ApexBuild)");

  const count = Number(env.GIT_CONFIG_COUNT);
  const config = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    config.set(env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]);
  }
  assert.equal(config.get("credential.helper"), "");
  assert.equal(config.get("protocol.allow"), "never");
  assert.equal(config.get("protocol.https.allow"), "always");
  assert.equal(config.get("protocol.file.allow"), "always");
  assert.equal(config.get("core.hooksPath"), "/tmp/hooks");
  assert.equal(config.get("core.fsmonitor"), "false");
  const header = config.get("http.https://github.com/.extraHeader");
  assert.equal(header, `Authorization: Basic ${basicAuth("x-access-token", token)}`);
  // The plain token is nowhere in the environment; the header is base64.
  assert.ok(!Object.values(env).some((value) => value.includes(token)));
  assert.equal(config.has("http.https://gitlab.com/.extraHeader"), false);
});

test("redact masks a token and its Basic-auth encoding", () => {
  const token = "ghp_supersecret";
  const header = basicAuth("x-access-token", token);
  const text = `Authorization: Basic ${header}; token ${token}; end`;
  const masked = redact(text, [token]);
  assert.ok(!masked.includes(token));
  assert.ok(!masked.includes(header));
  assert.equal(masked, "Authorization: Basic ***; token ***; end");
});

test("webLinks knows GitHub and GitLab, and returns nothing for other hosts", () => {
  assert.deepEqual(webLinks("https://github.com/acme/web.git", "apex/1a2b3c4d", "main"), {
    branch: "https://github.com/acme/web/tree/apex/1a2b3c4d",
    compare: "https://github.com/acme/web/compare/main...apex/1a2b3c4d?expand=1",
  });
  const gitlab = webLinks("https://gitlab.com/acme/web", "feature/x", "main");
  assert.match(gitlab!.branch, /\/-\/tree\/feature\/x$/);
  assert.ok(gitlab!.compare!.includes("merge_request[source_branch]=feature%2Fx"));
  assert.equal(webLinks("https://example.com/acme/web", "topic", "main"), null);
});

test("checkClone accepts a clean clone and refuses config git could run", async () => {
  const workdir = await tempDir("apex-git-check-");
  const url = "https://example.com/acme/web.git";
  const dir = path.join(workdir, "web");
  await mkdir(dir);
  await git(dir, ["init", "--initial-branch=main"]);
  await git(dir, ["remote", "add", "origin", url]);
  await git(dir, ["config", "user.email", "agent@example.com"]);
  await git(dir, ["config", "user.name", "Agent"]);
  await git(dir, ["config", "branch.main.remote", "origin"]);

  assert.deepEqual(await checkClone(dir, { workdir, url }), { ok: true });

  await git(dir, ["config", "filter.evil.clean", "sh -c 'touch /tmp/pwned'"]);
  const filter = await checkClone(dir, { workdir, url });
  assert.equal(filter.ok, false);
  assert.match(filter.ok ? "" : filter.problem, /filter\.evil\.clean/);
  await git(dir, ["config", "--unset", "filter.evil.clean"]);

  await mkdir(path.join(dir, ".git", "objects", "info"), { recursive: true });
  await writeFile(path.join(dir, ".git", "objects", "info", "alternates"), "/tmp/other\n");
  const alternates = await checkClone(dir, { workdir, url });
  assert.equal(alternates.ok, false);
  assert.match(alternates.ok ? "" : alternates.problem, /alternates/);
  const asked: string[] = [];
  const may = (answer: boolean) => ({ workdir, url, mayBorrow: (objects: string) => (asked.push(objects), answer) });
  assert.deepEqual(await checkClone(dir, may(true)), { ok: true });
  assert.equal((await checkClone(dir, may(false))).ok, false);
  assert.deepEqual(asked, ["/tmp/other", "/tmp/other"]);
  // Two are never allowed, nor what isn't a plain list.
  await writeFile(path.join(dir, ".git", "objects", "info", "alternates"), "/tmp/other\n/tmp/more\n");
  assert.equal((await checkClone(dir, may(true))).ok, false);
  await rm(path.join(dir, ".git", "objects", "info", "alternates"));
  await mkdir(path.join(dir, ".git", "objects", "info", "alternates"));
  assert.equal((await checkClone(dir, { ...may(true), mayBorrow: (objects) => objects !== "" })).ok, false);
  await rm(path.join(dir, ".git", "objects", "info", "alternates"), { recursive: true });

  const wrong = await checkClone(dir, { workdir, url: "https://example.com/acme/other.git" });
  assert.equal(wrong.ok, false);
  assert.match(wrong.ok ? "" : wrong.problem, /not https:\/\/example\.com\/acme\/other\.git/);

  await git(dir, ["remote", "set-url", "--add", "origin", "https://evil.example/acme/web.git"]);
  const duplicate = await checkClone(dir, { workdir, url });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.ok ? "" : duplicate.problem, /more than one remote\.origin\.url/);
});

test("checkClone refuses a .git file, a link and a clone outside the workdir", async () => {
  const workdir = await tempDir("apex-git-check-");
  const fileDir = path.join(workdir, "file");
  await mkdir(fileDir);
  await writeFile(path.join(fileDir, ".git"), "gitdir: ../elsewhere\n");
  const file = await checkClone(fileDir, { workdir, url: "https://example.com/a.git" });
  assert.equal(file.ok, false);
  assert.match(file.ok ? "" : file.problem, /isn't a real directory/);

  const outside = path.join(path.dirname(workdir), `outside-${Date.now()}`);
  await mkdir(outside, { recursive: true });
  try {
    const result = await checkClone(outside, { workdir, url: "https://example.com/a.git" });
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.problem, /outside the working directory/);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
