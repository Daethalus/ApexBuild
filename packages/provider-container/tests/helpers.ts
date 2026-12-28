import type { SandboxSpec, SandboxProvider } from "@apex/provider";
import type { EngineProviderOptions } from "@apex/provider/engine";
import { defaultWorkerSettings, type WorkerSettings } from "@apex/protocol/worker-settings";
import type { TestContext } from "node:test";

import { createContainerProvider, type ProviderInternals } from "../src/provider.ts";
import { FakeEngine } from "./fake-engine.ts";

export const TOKEN = "run-token-that-must-stay-secret";
export const OWNER = { installId: "install-1", workerId: "worker-1" };
export const never = new AbortController().signal;
/** Not in a container, whatever the tests run in. */
export const NOT_A_CONTAINER = { platform: "linux", hostname: "machine", read: async () => "" };

export type Setup = { engine: FakeEngine; provider: SandboxProvider; logs: string[]; options: EngineProviderOptions };

export function newEngine(t: TestContext, name: "docker" | "podman" = "docker"): FakeEngine {
  const engine = new FakeEngine(name);
  engine.addApexImage("apexbuild:dev");
  t.after(() => engine.cleanup());
  return engine;
}

export async function setup(
  t: TestContext,
  { engine = newEngine(t), settings = {}, internals = {}, options = {} }: {
    engine?: FakeEngine;
    settings?: Partial<WorkerSettings>;
    internals?: ProviderInternals;
    options?: Partial<EngineProviderOptions>;
  } = {}
): Promise<Setup> {
  const logs: string[] = [];
  const all: EngineProviderOptions = {
    engine,
    ...OWNER,
    apexImage: "apexbuild:dev",
    settings: { ...defaultWorkerSettings("server"), ...settings },
    backendUrl: "http://127.0.0.1:9",
    env: {},
    log: (...args) => logs.push(args.join(" ")),
    ...options,
  };
  const provider = await createContainerProvider(all, { self: NOT_A_CONTAINER, platform: "linux", measureDelayMs: 20, retryMs: 50, ...internals });
  t.after(() => provider.close?.());
  return { engine, provider, logs, options: all };
}

let runs = 0;
export function spec(mode: string, more: Partial<SandboxSpec> = {}): SandboxSpec {
  const runId = `run_${++runs}`;
  return {
    runId,
    attempt: 1,
    owner: OWNER.workerId,
    env: { APEX_BACKEND_URL: "http://127.0.0.1:9", APEX_RUN_ID: runId, APEX_FAKE_MODE: mode },
    runToken: TOKEN,
    timeoutMs: 60_000,
    ...more,
  };
}

export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Waited in vain: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
