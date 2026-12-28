// Tests for the local provider: the shared contract tests, plus its own
// sandbox directories, environment allowlist, sweep and runner entry.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../../../scripts/test-env.ts";

import type { SandboxSpec } from "@apex/provider";
import { contractTests } from "@apex/provider/testing";

import { allowlistedEnv } from "../src/env.ts";
import { createLocalProvider, type LocalProviderOptions } from "../src/index.ts";
import { STALE_MS } from "../src/sandbox-dir.ts";

/** The fixture runner the provider starts instead of the real one. */
const FIXTURE_RUNNER = fileURLToPath(new URL("./fixtures/runner/src/index.ts", import.meta.url));

const quiet = () => {};

/** Create a provider with the fixture runner. */
const providerWith = (sandboxRoot: string, options: Partial<LocalProviderOptions> = {}) =>
  createLocalProvider({
    runnerEntry: FIXTURE_RUNNER,
    sandboxRoot,
    owner: "local-test-worker",
    env: process.env,
    log: quiet,
    ...options,
  });

function specFor(
  out: string,
  options: { runId?: string; attempt?: number; timeoutMs?: number; env?: Record<string, string> } = {}
): SandboxSpec {
  return {
    runId: options.runId ?? `run-${Math.random().toString(36).slice(2)}`,
    attempt: options.attempt ?? 1,
    owner: "local-test-worker",
    env: {
      APEX_BACKEND_URL: "http://backend.test",
      APEX_RUN_ID: "run",
      APEX_FAKE_RUNNER_OUT: out,
      ...options.env,
    },
    runToken: "local-test-token",
    timeoutMs: options.timeoutMs ?? 30_000,
  };
}

async function waitForFile<T>(file: string, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(file, "utf8");
      if (text.trim()) return JSON.parse(text) as T;
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${file}.`);
}

type Observation = {
  cwd: string;
  env: Record<string, string | undefined>;
  argv: string[];
  token: string;
};

contractTests({
  name: "local",
  setup: (dir) => ({ SANDBOX_ROOT: path.join(dir, "sandboxes") }),
  createProvider: (env) => providerWith(env.SANDBOX_ROOT!, { env }),
});

test("each run gets a working directory and a short temp directory of its own", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const provider = await providerWith(root);
  const out = path.join(root, "observation.json");
  const runId = "workdir-run";
  let tmp = "";
  const sandbox = await provider.create(specFor(out, { runId }), new AbortController().signal);
  try {
    const observation = await waitForFile<Observation>(out);
    const sandboxDir = path.join(root, "local-test-worker", `${runId}.1`);
    assert.equal(observation.cwd, path.join(sandboxDir, "work"));
    assert.equal(observation.env.APEX_AGENT_WORKDIR, path.join(sandboxDir, "work"));
    tmp = observation.env.TMPDIR ?? "";
    assert.equal(observation.env.TMP, tmp);
    assert.equal(observation.env.TEMP, tmp);
    // Room for the names of Unix sockets, wherever the sandbox root is.
    assert.match(path.relative(tmpdir(), tmp), /^apex-[0-9a-f]{8}[\\/]\w{6}$/);
    assert.equal(existsSync(tmp), true);
    assert.equal(observation.token, "local-test-token");
    assert.equal(
      observation.argv.some((arg) => arg.includes("local-test-token")),
      false
    );
    await sandbox.exited;
  } finally {
    await sandbox.destroy();
  }
  assert.equal(existsSync(path.join(root, "local-test-worker", `${runId}.1`)), false);
  assert.equal(existsSync(tmp), false);
});

test("destroy removes the sandbox directory, even after a hard kill", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const provider = await providerWith(root);
  const runId = "killed-run";
  const dir = path.join(root, "local-test-worker", `${runId}.1`);
  const sandbox = await provider.create(
    specFor(path.join(root, "observation.json"), { runId, env: { APEX_FAKE_RUNNER_MODE: "sleep" } }),
    new AbortController().signal
  );
  await waitForFile(path.join(root, "observation.json"));
  assert.equal(existsSync(dir), true);
  await sandbox.destroy();
  assert.equal(existsSync(dir), false);
});

/** Waits until the process is gone. */
async function ended(pid: number) {
  for (const deadline = Date.now() + 10_000; ; await new Promise((resolve) => setTimeout(resolve, 25))) {
    try {
      process.kill(pid, 0);
      // Dead but not yet collected by this container's init.
      if (process.platform === "linux" && / Z /.test(await readFile(`/proc/${pid}/stat`, "utf8"))) return;
    } catch {
      return;
    }
    if (Date.now() > deadline) assert.fail(`Process ${pid} still runs.`);
  }
}

// Claude Code starts every command in a process group of its own.
test("destroy also stops a child in another process group", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const out = path.join(root, "observation.json");
  const provider = await providerWith(root);
  const spec = specFor(out, { env: { APEX_FAKE_RUNNER_MODE: "group" } });
  const sandbox = await provider.create(spec, new AbortController().signal);
  const { childPid } = await waitForFile<{ childPid: number }>(out);
  await sandbox.destroy();
  await ended(childPid);
});

test("a runner that ends leaves no process of its group behind", { skip: process.platform === "win32" && "POSIX process groups" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const out = path.join(root, "observation.json");
  const provider = await providerWith(root);
  const spec = specFor(out, { env: { APEX_FAKE_RUNNER_MODE: "leave" } });
  const sandbox = await provider.create(spec, new AbortController().signal);
  try {
    const { childPid } = await waitForFile<{ childPid: number }>(out);
    assert.equal((await sandbox.exited).ok, true);
    await ended(childPid);
  } finally {
    await sandbox.destroy();
  }
});

test("isolation is container only on a machine declared a sandbox, and the log warns", async () => {
  const logs: string[] = [];
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-"));
  const log = (...args: unknown[]) => void logs.push(args.join(" "));
  assert.equal((await providerWith(root, { log })).isolation, "none");
  assert.deepEqual(logs, []);
  assert.equal((await providerWith(root, { log, sandboxed: true })).isolation, "container");
  assert.match(logs.join("\n"), /full permissions and can read anything the worker can, including its token/);
});

test("the startup sweep removes old sandbox directories and keeps new ones", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const ownerDir = path.join(root, "local-test-worker");
  const oldDir = path.join(ownerDir, "old-run.1");
  const newDir = path.join(ownerDir, "new-run.1");
  await mkdir(path.join(oldDir, "work"), { recursive: true });
  await mkdir(path.join(newDir, "work"), { recursive: true });
  const old = new Date(Date.now() - STALE_MS - 60_000);
  await utimes(oldDir, old, old);

  await providerWith(root);
  assert.equal(existsSync(oldDir), false);
  assert.equal(existsSync(newDir), true);
});

test("model credentials pass from the worker's environment, listed for guarded mode to hide", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const provider = await providerWith(root, {
    env: {
      ...process.env,
      OPENAI_API_KEY: "sk-test",
      APEX_SHELL_ALLOWED_DOMAINS: "example.com",
      SOME_OTHER_KEY: "not-passed",
    },
  });

  const out = path.join(root, "observation.json");
  const sandbox = await provider.create(specFor(out), new AbortController().signal);
  try {
    const observation = await waitForFile<Observation>(out);
    assert.equal(observation.env.OPENAI_API_KEY, "sk-test");
    assert.equal(observation.env.APEX_SHELL_ALLOWED_DOMAINS, "example.com");
    assert.equal(observation.env.SOME_OTHER_KEY, undefined);
    const names = (observation.env.APEX_CREDENTIAL_ENV ?? "").split(",");
    // Every model credential, set or not: the runner may add a workspace's.
    assert.ok(names.includes("OPENAI_API_KEY"));
    assert.ok(names.includes("CLAUDE_CODE_OAUTH_TOKEN"));
    assert.ok(!names.includes("APEX_SHELL_ALLOWED_DOMAINS"));
    await sandbox.exited;
  } finally {
    await sandbox.destroy();
  }
});

test("the allowlist never passes the server's own settings", () => {
  const env = allowlistedEnv({
    PATH: "/bin",
    APEX_CLAUDE_PATH: "/app/claude",
    APEX_CODEX_PATH: "/app/codex",
    PI_PACKAGE_DIR: "/app/pi",
    APEX_SECRETS_KEY: "secret",
    APEX_LAUNCH_TOKEN: "secret",
    APEX_RUN_TOKEN: "secret",
    NODE_OPTIONS: "--inspect",
    ELECTRON_RUN_AS_NODE: "1",
  });
  assert.deepEqual(env, {
    PATH: "/bin",
    APEX_CLAUDE_PATH: "/app/claude",
    APEX_CODEX_PATH: "/app/codex",
    PI_PACKAGE_DIR: "/app/pi",
  });
});

/** What the fixture runner sees when `options` start it. */
async function observe(root: string, options: Partial<LocalProviderOptions>): Promise<Observation> {
  const provider = await providerWith(path.join(root, "sandboxes"), options);
  const out = path.join(root, `observation-${Math.random().toString(36).slice(2)}.json`);
  const sandbox = await provider.create(specFor(out), new AbortController().signal);
  try {
    const observation = await waitForFile<Observation>(out);
    await sandbox.exited;
    return observation;
  } finally {
    await sandbox.destroy();
  }
}

test("the runner entry can be a bundled .js file anywhere", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const bundled = path.join(root, "app with spaces", "runner.js");
  await mkdir(path.dirname(bundled));
  await writeFile(path.join(path.dirname(bundled), "package.json"), '{"type":"module"}');
  await writeFile(
    bundled,
    `import { writeFileSync } from "node:fs";
process.stdin.resume().on("end", () => {
  writeFileSync(process.env.APEX_FAKE_RUNNER_OUT, JSON.stringify({ argv: process.argv.slice(1) }));
});
`
  );
  const observation = await observe(root, { runnerEntry: bundled });
  assert.deepEqual(observation.argv, [bundled]);
});

test("a missing runner entry fails at startup", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const missing = path.join(root, "runner.js");
  await assert.rejects(providerWith(root, { runnerEntry: missing }), {
    message: `No runner found at ${missing}.`,
  });
});

test("only under Electron is the runner told to run as Node", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  assert.equal((await observe(root, { electron: true })).env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal((await observe(root, { electron: false, env })).env.ELECTRON_RUN_AS_NODE, undefined);
});

test("guarded agents may not read other runs' directories or what the server names", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "apex-local-test-"));
  const data = path.join(root, "data");
  const { env } = await observe(root, { denyRead: [data] });
  assert.deepEqual(env.APEX_DENY_READ?.split(path.delimiter), [
    path.join(root, "sandboxes"),
    path.dirname(env.TMPDIR ?? ""),
    ...(process.platform === "linux" ? new Set(["/tmp", tmpdir()]) : []),
    data,
  ]);
});
