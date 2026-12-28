// Against a real Docker or Podman, and skipped without one:
//
//   APEX_REAL_ENGINE=docker|podman node --test tests/real.test.ts
//
// APEX_REAL_GPU=1 also needs an NVIDIA GPU. It downloads a Node image and
// builds a small stand-in for ApexBuild's from it.
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import type { SandboxProvider, SandboxSpec } from "@apex/provider";
import type { ContainerEngine, EngineProviderOptions } from "@apex/provider/engine";
import { defaultWorkerSettings, type WorkerSettings } from "@apex/protocol/worker-settings";

import { listVolumes, ownerFilters, removeVolume } from "../src/names.ts";
import { createContainerProvider, detect, inspectImage } from "../src/index.ts";
import { never, TOKEN } from "./helpers.ts";

const wanted = process.env.APEX_REAL_ENGINE;
const BASE = "docker.io/library/node:24-trixie-slim";
const STAND_IN = "localhost/apex-real-test:stand-in";
const owner = { installId: `test-${randomBytes(4).toString("hex")}`, workerId: "real" };

describe("a real engine", { skip: wanted !== "docker" && wanted !== "podman" && "APEX_REAL_ENGINE isn't set", timeout: 20 * 60_000 }, () => {
  let engine: ContainerEngine;
  let provider: SandboxProvider;
  let server: http.Server;
  let backendUrl: string;
  const folder = mkdtempSync(path.join(tmpdir(), "apex-real-"));
  const log = (...args: unknown[]) => console.log("  ", ...args);

  const start = (settings: Partial<WorkerSettings> = {}) => {
    const options: EngineProviderOptions = {
      engine, ...owner, apexImage: STAND_IN, backendUrl, env: {}, log,
      settings: { ...defaultWorkerSettings("server"), ...settings },
    };
    return createContainerProvider(options);
  };
  let count = 0;
  const run = async (from: SandboxProvider, mode: string, more: Partial<SandboxSpec> = {}) => {
    const runId = `run-${++count}`;
    const sandbox = await from.create(
      { runId, attempt: 1, owner: owner.workerId, env: { APEX_BACKEND_URL: backendUrl, APEX_RUN_ID: runId, APEX_FAKE_MODE: mode }, runToken: TOKEN, timeoutMs: 120_000, ...more },
      never
    );
    const info = await sandbox.exited;
    const output = sandbox.output!();
    await sandbox.destroy();
    return { info, output };
  };
  const session = (id: string) => ({ session: { id, kind: "chat" as never } });

  before(async () => {
    const detected = await detect({ engine: wanted as "docker" | "podman", apexImage: STAND_IN, release: null, env: process.env, log });
    console.log(JSON.stringify(detected.capabilities, null, 2));
    assert.ok(detected.engine, "the engine doesn't answer");
    engine = detected.engine;
    writeFileSync(
      path.join(folder, "Dockerfile"),
      `FROM ${BASE}
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git
COPY app /app
ENV APEX_RUNNER_ENTRY=/app/runner/index.js
`
    );
    cpSync(path.join(import.meta.dirname, "fixtures/app"), path.join(folder, "app"), { recursive: true });
    await engine.run(["build", "--tag", STAND_IN, folder], { timeoutMs: 10 * 60_000, onOutput: (text) => void process.stdout.write(text) });
    server = http.createServer((request, response) => response.end(`${request.url} answered`));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    provider = await start();
  });

  after(async () => {
    await provider?.close?.();
    server?.close();
    if (engine) {
      const { stdout } = await engine.run(["ps", "--all", ...ownerFilters(owner), "--format", "{{.Names}}"]);
      for (const name of await listVolumes(engine, owner)) await removeVolume(engine, owner, name);
      assert.equal(stdout.trim(), "", "containers stayed behind");
    }
    rmSync(folder, { recursive: true, force: true });
  });

  test("a run, through the relay", async () => {
    const { info, output } = await run(provider, "relay");
    assert.deepEqual(info, { ok: true, exitCode: 0 });
    assert.match(output, /hello 200 \/api\/runner\/hello answered/);
    assert.match(output, /\/api\/workers 403/);
  });

  test("a failure, the deadline, the memory limit", async () => {
    const failed = await run(provider, "fail");
    assert.deepEqual([failed.info.exitCode, failed.info.reason], [3, "the fake runner failed"]);
    assert.match((await run(provider, "sleep", { timeoutMs: 3_000 })).info.reason!, /time limit/);
    const limited = await start({ memoryMib: 512, cpus: 0.5 });
    try {
      assert.match((await run(limited, "memory")).info.reason!, /512 MiB of memory/);
    } finally {
      await limited.close!();
    }
  });

  test("session files over two runs, packed and unpacked, then deleted", async () => {
    assert.match((await run(provider, "exit", session("s"))).output, /run 1/);
    assert.match((await run(provider, "exit", session("s"))).output, /run 2/);
    const data = provider.sessionData!;
    for (let tries = 0; tries < 60 && (await data.list())[0]?.bytes === undefined; tries++) await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok((await data.list())[0]!.bytes! > 0);
    await data.apply([{ sessionId: "s", action: "compact" }]);
    assert.equal((await data.list())[0]!.state, "compacted");
    assert.match((await run(provider, "exit", session("s"))).output, /run 3/);
    assert.equal((await data.list())[0]!.state, "ready");
    await data.apply([{ sessionId: "s", action: "delete" }]);
    assert.deepEqual(await data.list(), []);
  });

  test("images: a Dockerfile, a run in it, and one that can't work", async () => {
    const checkout = path.join(folder, "checkout");
    mkdirSync(checkout);
    writeFileSync(path.join(checkout, "Dockerfile"), `FROM ${STAND_IN}\nRUN echo made > /made\nENV FROM_DOCKERFILE=yes\n`);
    const images = provider.images!;
    let text = "";
    const hooks = { log: (piece: string) => void (text += piece) };
    const request = { id: "img_real", kind: "dockerfile" as const, directory: checkout, dockerfile: "Dockerfile", context: ".", commit: "c1" };
    await images.prepare(request, hooks, never);
    assert.match(text, /made/);
    assert.equal((await images.list())[0]!.commit, "c1");
    assert.equal((await run(provider, "exit", { imageId: "img_real" })).info.ok, true);
    await assert.rejects(images.prepare({ id: "img_alpine", kind: "registry", image: "alpine:3" }, hooks, never), /Alpine/);
    await images.prune(new Set());
    assert.deepEqual(await images.list(), []);
    assert.ok(await inspectImage(engine, STAND_IN), "only its own images are deleted");
  });

  test("aborted: nothing stays", async () => {
    const abort = new AbortController();
    const creating = provider.create(
      { runId: "aborted", attempt: 1, owner: "real", env: {}, runToken: TOKEN, timeoutMs: 60_000, ...session("gone") },
      abort.signal
    );
    setTimeout(() => abort.abort(), 700);
    await creating.then((sandbox) => sandbox.destroy(), () => {});
    const { stdout } = await engine.run(["ps", "--all", ...ownerFilters(owner), "--format", "{{.Names}}"]);
    assert.doesNotMatch(stdout, /-run-/);
  });

  test("the GPU", { skip: process.env.APEX_REAL_GPU !== "1" && "APEX_REAL_GPU isn't set" }, async () => {
    const { capabilities } = await detect({ engine: wanted as "docker" | "podman", apexImage: STAND_IN, release: null, env: process.env, log });
    assert.equal(capabilities.gpu.available, true, capabilities.gpu.reason);
    const withGpu = await start({ gpu: true });
    try {
      assert.equal((await run(withGpu, "exit")).info.ok, true);
    } finally {
      await withGpu.close!();
    }
  });
});
