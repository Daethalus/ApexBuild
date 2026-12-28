// Contract tests every provider runs (`./index.ts`).
//
// The provider must be configured to start the harness's fake runner, which
// reads `APEX_FAKE_RUNNER_*` from the environment it is given (they arrive
// through `SandboxSpec.env`) and writes what it saw to
// `APEX_FAKE_RUNNER_OUT`:
//
//   {
//     "cwd": "…",
//     "env": { … },
//     "argv": ["…"],           // its own arguments
//     "token": "…",            // what it read on stdin
//     "childPid": 1234          // mode "child" only
//   }
//
// Modes: "exit" (status 0), "fail" (a stderr line and status 3), "sleep"
// (until killed), "child" (spawn a sleeping child, then sleep). The fake runner
// is part of the provider's test fixtures; `provider-local/tests/fixtures/`
// has the reference implementation.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { Sandbox, SandboxProvider, SandboxSpec } from "./index.ts";

export type ContractOptions = {
  /** Provider name, for test titles. */
  name: string;
  /**
   * Create the provider under test. `env` is the worker's environment: it
   * holds the provider's settings and the values the allowlist tests use.
   */
  createProvider(
    env: Record<string, string | undefined>
  ): Promise<SandboxProvider> | SandboxProvider;
  /**
   * Provider settings that point it at the fake runner, merged into `env`.
   * A function receives the test's temporary directory.
   */
  setup?:
    | Record<string, string | undefined>
    | ((dir: string) => Record<string, string | undefined>);
  /** Remove anything else the provider created outside its sandboxes. */
  cleanup?(): Promise<void> | void;
};

/** A variable, and its value, that must never reach a sandbox. */
const UNLISTED = "APEX_FAKE_CONTRACT_UNLISTED";
const UNLISTED_VALUE = "must-not-reach-the-runner";
const WORKER_TOKEN = "worker-token-must-not-reach-the-runner";

type Observation = {
  cwd: string;
  env: Record<string, string | undefined>;
  argv: string[];
  token: string;
  childPid?: number;
};

type FakeMode = "exit" | "fail" | "sleep" | "child";

function specFor(
  out: string,
  options: {
    runToken?: string;
    timeoutMs?: number;
    mode?: FakeMode;
    env?: Record<string, string>;
  } = {}
): SandboxSpec {
  return {
    runId: `run-${Math.random().toString(36).slice(2)}`,
    attempt: 1,
    owner: "contract-worker",
    env: {
      APEX_BACKEND_URL: "http://backend.test",
      APEX_RUN_ID: "run",
      APEX_FAKE_RUNNER_OUT: out,
      APEX_FAKE_RUNNER_MODE: options.mode ?? "exit",
      ...options.env,
    },
    runToken: options.runToken ?? "contract-run-token",
    timeoutMs: options.timeoutMs ?? 30_000,
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(label: string, fn: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await wait(25);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function contractTests(options: ContractOptions): void {
  const title = (name: string) => `${options.name}: ${name}`;

  /** Where the fake runner writes, in the test's temp dir. */
  const outPath = (dir: string) => path.join(dir, "observation.json");

  /** What the fake runner saw, once it has written it. */
  async function waitForObservation(out: string): Promise<Observation> {
    let observation: Observation | undefined;
    await waitUntil(`the fake runner to write ${out}`, async () => {
      const text = existsSync(out) ? await readFile(out, "utf8").catch(() => "") : "";
      if (text.trim()) observation = JSON.parse(text) as Observation;
      return !!observation;
    });
    return observation!;
  }

  /** One provider and one temp dir per test. */
  async function withProvider(
    fn: (provider: SandboxProvider, dir: string) => Promise<void>
  ): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), "apex-provider-contract-"));
    try {
      const setup = typeof options.setup === "function" ? options.setup(dir) : options.setup;
      const provider = await options.createProvider({
        ...process.env,
        ...setup,
        APEX_WORKER_TOKEN: WORKER_TOKEN,
        [UNLISTED]: UNLISTED_VALUE,
      });
      await fn(provider, dir);
    } finally {
      try {
        await options.cleanup?.();
      } catch {
        // Best effort.
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {}
      );
    }
  }

  test(title("create resolves and exited reports a normal exit"), async () => {
    await withProvider(async (provider, dir) => {
      const sandbox = await provider.create(
        specFor(outPath(dir), { mode: "exit" }),
        new AbortController().signal
      );
      try {
        const info = await sandbox.exited;
        assert.equal(info.ok, true, info.reason);
        assert.equal(sandbox.runId.startsWith("run-"), true);
        assert.equal(sandbox.attempt, 1);
        assert.ok(sandbox.id.length > 0);
      } finally {
        await sandbox.destroy();
      }
    });
  });

  test(title("a failing runner reports ok false with its last stderr line"), async () => {
    await withProvider(async (provider, dir) => {
      const sandbox = await provider.create(
        specFor(outPath(dir), { mode: "fail" }),
        new AbortController().signal
      );
      try {
        const info = await sandbox.exited;
        assert.equal(info.ok, false);
        assert.match(info.reason ?? "", /fake runner failed/);
      } finally {
        await sandbox.destroy();
      }
    });
  });

  test(title("the run token arrives on stdin, never in the environment or arguments"), async () => {
    await withProvider(async (provider, dir) => {
      const token = `token-${Math.random().toString(36).slice(2)}`;
      const out = outPath(dir);
      const sandbox = await provider.create(
        specFor(out, { mode: "exit", runToken: token }),
        new AbortController().signal
      );
      try {
        const observation = await waitForObservation(out);
        assert.equal(observation.token, token, "the fake runner should read the token on stdin");
        assert.equal(observation.env.APEX_RUN_TOKEN, undefined);
        assert.equal(observation.env.APEX_RUN_TOKEN_FILE, undefined);
        assert.ok(
          !observation.argv.some((arg) => arg.includes(token)),
          "the token must not be in the runner's arguments"
        );
        await sandbox.exited;
      } finally {
        await sandbox.destroy();
      }
    });
  });

  test(title("the worker's environment doesn't reach the sandbox"), async () => {
    await withProvider(async (provider, dir) => {
      const out = outPath(dir);
      const sandbox = await provider.create(
        specFor(out, { mode: "exit" }),
        new AbortController().signal
      );
      try {
        const observation = await waitForObservation(out);
        assert.equal(observation.env[UNLISTED], undefined);
        assert.equal(observation.env.APEX_WORKER_TOKEN, undefined);
        assert.equal(observation.env.APEX_BACKEND_URL, "http://backend.test");
        assert.equal(observation.env.APEX_FAKE_RUNNER_OUT, out);
        await sandbox.exited;
      } finally {
        await sandbox.destroy();
      }
    });
  });

  test(title("timeoutMs stops a sandbox that doesn't exit"), async () => {
    await withProvider(async (provider, dir) => {
      const sandbox = await provider.create(
        specFor(outPath(dir), { mode: "sleep", timeoutMs: 500 }),
        new AbortController().signal
      );
      try {
        const info = await sandbox.exited;
        assert.equal(info.ok, false, "a killed runner is not a successful exit");
        assert.ok(info.reason);
      } finally {
        await sandbox.destroy();
      }
    });
  });

  test(title("destroy stops a running sandbox and is idempotent"), async () => {
    await withProvider(async (provider, dir) => {
      const out = outPath(dir);
      const sandbox = await provider.create(
        specFor(out, { mode: "sleep" }),
        new AbortController().signal
      );
      await waitForObservation(out);
      const exited = sandbox.exited;
      await sandbox.destroy();
      await exited;
      await sandbox.destroy();
      await sandbox.destroy();
    });
  });

  test(title("destroy stops the sandbox's child processes"), async () => {
    await withProvider(async (provider, dir) => {
      const out = outPath(dir);
      const sandbox = await provider.create(
        specFor(out, { mode: "child" }),
        new AbortController().signal
      );
      try {
        const observation = await waitForObservation(out);
        assert.ok(observation.childPid, "the fake runner should report its child's PID");
        assert.equal(alive(observation.childPid), true);
        await sandbox.destroy();
        await waitUntil(
          "the child process to stop",
          () => !alive(observation.childPid!)
        );
      } finally {
        await sandbox.destroy();
      }
    });
  });

  test(title("an aborted signal rejects create or destroys what it started"), async () => {
    await withProvider(async (provider, dir) => {
      const out = outPath(dir);
      const aborted = AbortSignal.abort();
      let sandbox;
      try {
        sandbox = await provider.create(specFor(out, { mode: "sleep" }), aborted);
      } catch {
        return;
      }
      try {
        const destroyed = await Promise.race([
          sandbox.exited.then(() => true),
          wait(5_000).then(() => false),
        ]);
        assert.equal(
          destroyed,
          true,
          "create resolved after an abort, so the sandbox must have been destroyed"
        );
      } finally {
        await sandbox.destroy();
      }
    });
  });
}
