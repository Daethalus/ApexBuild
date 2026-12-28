// A backend, providers and sandboxes that only exist in memory.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  ClaimedRun,
  ClaimRequest,
  Heartbeat,
  HeartbeatResponse,
  ImageLogChunk,
  SandboxExit,
} from "@apex/protocol/dispatch";
import type { GitAccessResponse } from "@apex/protocol/git";
import {
  type Availability,
  defaultWorkerSettings,
  type WorkerCapabilities,
  type WorkerSettings,
} from "@apex/protocol/worker-settings";
import type { ImageStore, Sandbox, SandboxExitInfo, SandboxProvider, SandboxSpec, SessionDataStore } from "@apex/provider";
import type { ContainerEngine } from "@apex/provider/engine";

import type { WorkerBackend } from "../src/backend.ts";
import type { Detected, ProviderSource } from "../src/runtimes.ts";
import { SandboxWorker, type WorkerOptions } from "../src/worker.ts";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function waitFor<T>(label: string, fn: () => T | Promise<T>, timeout = 20_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export class FakeSandbox implements Sandbox {
  readonly id: string;
  readonly runId: string;
  readonly attempt: number;
  readonly exit = deferred<SandboxExitInfo>();
  readonly exited = this.exit.promise;
  destroyed = 0;
  /** When set, `destroy` waits for it, like a kill that takes a while. */
  destroyGate: Promise<void> | null = null;

  constructor(runId: string, attempt: number) {
    this.id = `pid-${runId}-${attempt}`;
    this.runId = runId;
    this.attempt = attempt;
  }

  async destroy() {
    this.destroyed++;
    if (this.destroyGate) await this.destroyGate;
    this.exit.resolve({ ok: true });
  }
}

export class FakeProvider implements SandboxProvider {
  readonly name: string;
  readonly isolation: SandboxProvider["isolation"] = "none";
  images?: ImageStore;
  sessionData?: SessionDataStore;
  closed = 0;
  readonly specs: SandboxSpec[] = [];
  readonly sandboxes: FakeSandbox[] = [];
  constructor(name = "fake") {
    this.name = name;
  }

  async close() {
    this.closed++;
  }

  gate: { promise: Promise<void>; resolve: () => void } | null = null;
  failWith: Error | null = null;

  async create(spec: SandboxSpec, _signal: AbortSignal): Promise<Sandbox> {
    this.specs.push(spec);
    if (this.failWith) throw this.failWith;
    const sandbox = new FakeSandbox(spec.runId, spec.attempt);
    this.sandboxes.push(sandbox);
    if (this.gate) {
      const gate = this.gate;
      this.gate = null;
      await gate.promise;
    }
    return sandbox;
  }

  holdNext() {
    const gate = deferred<void>();
    this.gate = gate;
    return gate;
  }
}

export class StubBackend implements WorkerBackend {
  readonly batches: ClaimedRun[][] = [];
  claimCalls = 0;
  readonly heartbeats: Heartbeat[] = [];
  readonly exits: { runId: string; exit: SandboxExit }[] = [];
  destroyNext: HeartbeatResponse["destroy"] = [];
  /** The settings every answer carries. */
  settings: { revision: number; value: WorkerSettings } | undefined;
  /** More of the answers. */
  answer: Partial<HeartbeatResponse> = {};
  imageAccess: GitAccessResponse | Error = { ok: false, error: "No repository." };
  readonly logs: { id: string; seq: number; text: string }[] = [];

  /** Change settings, as the page does it. */
  set(patch: Partial<WorkerSettings>) {
    this.settings = {
      revision: (this.settings?.revision ?? 0) + 1,
      value: { ...(this.settings?.value ?? defaultWorkerSettings("local")), ...patch },
    };
  }

  /** Who asked to read which repository, and the answer. */
  readonly repositoryAsks: { runId: string; id: string }[] = [];
  repositoryAccess: (runId: string, id: string) => GitAccessResponse | Promise<GitAccessResponse> = () => ({ ok: false, error: "No repository." });

  async repositoryGit(runId: string, id: string) {
    this.repositoryAsks.push({ runId, id });
    return this.repositoryAccess(runId, id);
  }

  async imageGit() {
    if (this.imageAccess instanceof Error) throw this.imageAccess;
    return this.imageAccess;
  }

  async imageLog(id: string, chunk: ImageLogChunk) {
    this.logs.push({ id, seq: chunk.seq, text: chunk.text });
  }

  logOf(id: string) {
    return this.logs.filter((chunk) => chunk.id === id).map((chunk) => chunk.text).join("");
  }
  /** How many heartbeats fail before one is answered. */
  heartbeatFailures = 0;
  readonly #waiting = new Set<() => void>();

  /** Queue a batch for a claim that is waiting now, or the next one. */
  push(batch: ClaimedRun[]) {
    this.batches.push(batch);
    for (const wake of [...this.#waiting]) wake();
  }

  readonly claims: ClaimRequest[] = [];
  /** When set, every claim throws it. */
  claimError: Error | null = null;

  async claim(request: ClaimRequest, signal: AbortSignal) {
    this.claimCalls++;
    this.claims.push(request);
    if (this.claimError) throw this.claimError;
    for (;;) {
      const batch = this.batches.shift();
      if (batch) return batch;
      if (signal.aborted) return [];
      await new Promise<void>((resolve) => {
        const done = () => {
          this.#waiting.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        this.#waiting.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  async heartbeat(report: Heartbeat): Promise<HeartbeatResponse> {
    if (this.heartbeatFailures > 0) {
      this.heartbeatFailures--;
      throw new Error("connect ECONNREFUSED");
    }
    this.heartbeats.push(report);
    const { sessionData, deleteCopies, ...answer } = this.answer;
    return {
      destroy: this.destroyNext,
      ...(this.settings && { installId: "install", workerId: "tester", settings: this.settings }),
      ...answer,
      ...(report.sessionData && sessionData && { sessionData }),
      ...(report.sessionData?.copies && deleteCopies && { deleteCopies }),
    };
  }

  /** Called after each exit report. */
  onExit: (() => void) | null = null;

  async sandboxExited(runId: string, exit: SandboxExit) {
    this.exits.push({ runId, exit });
    this.onExit?.();
  }
}

export function claimed(runId = `run-${randomUUID()}`): ClaimedRun {
  return {
    runId,
    attempt: 1,
    token: `token-${randomUUID()}`,
    timeoutMs: 60_000,
  };
}

const yes: Availability = { available: true };
export const no = (reason: string): Availability => ({ available: false, reason });

/** A machine that has everything, except what `missing` says. */
export function machine(missing: Partial<WorkerCapabilities> = {}): Detected {
  const capabilities: WorkerCapabilities = {
    platform: "linux",
    arch: "x64",
    docker: yes,
    podman: no("Podman isn't installed."),
    sandbox: yes,
    gpu: yes,
    ...missing,
  };
  const engine = { name: "docker", version: "29", rootless: false } as ContainerEngine;
  return { capabilities, engine: capabilities.docker.available ? engine : null, apexImage: "apexbuild:test" };
}

/** Always this provider, on a machine that has everything. */
export const sourceOf = (provider: SandboxProvider): ProviderSource => ({
  detect: async () => machine(),
  create: async () => provider,
});

const folder = mkdtempSync(path.join(tmpdir(), "apex-worker-test-"));
process.on("exit", () => rmSync(folder, { recursive: true, force: true }));

export function makeWorker(
  backend: StubBackend,
  provider: SandboxProvider | ProviderSource,
  slots = 4,
  extra: Partial<WorkerOptions> = {}
): { worker: SandboxWorker; logs: string[] } {
  if (!backend.settings) backend.set({ slots });
  const logs: string[] = [];
  const worker = new SandboxWorker({
    ...("detect" in provider ? provider : sourceOf(provider)),
    instanceId: randomUUID(),
    backendUrl: "http://backend.test",
    backend,
    imageFolder: path.join(folder, randomUUID()),
    heartbeatMs: 60_000,
    log: (...args) => logs.push(args.join(" ")),
    ...extra,
  });
  return { worker, logs };
}
