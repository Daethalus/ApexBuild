// Against a real Docker or Podman, and skipped without one:
//
//   APEX_REAL_ENGINE=docker|podman node --test tests/real.test.ts
//
// APEX_REAL_GPU=1 also needs an NVIDIA GPU. It downloads a Node image and
// builds a small stand-in for ApexBuild's from it. What sandboxes left is only
// tried after `npm run build -w @apex/provider-boxlite`.
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import type { SandboxProvider, SandboxSpec } from "@apex/provider";
import type { ContainerEngine, EngineProviderOptions } from "@apex/provider/engine";
import { defaultWorkerSettings, type WorkerSettings } from "@apex/protocol/worker-settings";

import { isPodman } from "../src/engine.ts";
import { createVolume, listVolumes, ownerFilters, prefixOf, removeVolume, volumeLabels } from "../src/names.ts";
import { createContainerProvider, detect, inspectImage, sandboxVolumes } from "../src/index.ts";
import { never, TOKEN } from "./helpers.ts";
import { printEngine, printState } from "./real-help.ts";

const wanted = process.env.APEX_REAL_ENGINE;
const BASE = "docker.io/library/node:24-trixie-slim";
const STAND_IN = "localhost/apex-real-test:stand-in";
const SANDBOX_CODE = path.join(import.meta.dirname, "../../provider-boxlite/dist/host");
const owner = { installId: `test-${randomBytes(4).toString("hex")}`, workerId: "real" };

describe("a real engine", { skip: wanted !== "docker" && wanted !== "podman" && "APEX_REAL_ENGINE isn't set", timeout: 20 * 60_000 }, () => {
  let engine: ContainerEngine;
  let provider: SandboxProvider;
  let server: http.Server;
  let backendUrl: string;
  const folder = mkdtempSync(path.join(tmpdir(), "apex-real-"));
  const log = (...args: unknown[]) => console.log("  ", ...args);

  const start = (settings: Partial<WorkerSettings> = {}, signal?: AbortSignal) => {
    const options: EngineProviderOptions = {
      engine, ...owner, apexImage: STAND_IN, backendUrl, env: {}, log,
      settings: { ...defaultWorkerSettings("server"), ...settings },
      ...(signal && { signal }),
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
    await printEngine(engine);
    writeFileSync(
      path.join(folder, "Dockerfile"),
      `FROM ${BASE}
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git
COPY app /app
${existsSync(SANDBOX_CODE) ? "COPY boxlite /app/boxlite" : ""}
ENV APEX_RUNNER_ENTRY=/app/runner/index.js
`
    );
    cpSync(path.join(import.meta.dirname, "fixtures/app"), path.join(folder, "app"), { recursive: true });
    if (existsSync(SANDBOX_CODE)) cpSync(SANDBOX_CODE, path.join(folder, "boxlite"), { recursive: true });
    await engine.run(["build", "--tag", STAND_IN, folder], { timeoutMs: 10 * 60_000, onOutput: (text) => void process.stdout.write(text) });
    server = http.createServer((request, response) => response.end(`${request.url} answered`));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    provider = await start();
  });

  afterEach(async (context) => {
    if (engine && !(context as { passed?: boolean }).passed) await printState(engine, owner, context.name);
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

  test("what all runs share, one can't change", async () => {
    const { output } = await run(provider, "takeover");
    assert.doesNotMatch(output, /possible/);
    assert.equal(output.match(/refused EROFS/g)?.length, 3, output);
    assert.equal((await run(provider, "relay")).info.ok, true);
  });

  test("a clone borrows from a copy, which the run can't change and another run doesn't get", async () => {
    const url = "https://github.com/octocat/Hello-World.git";
    const [id, other] = ["aaaaaaaa-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000002"];
    const store = provider.repositories!;
    for (const each of [id, other, id]) await store.update({ id: each, url, auth: null }, never);
    assert.deepEqual((await store.list()).map((copy) => copy.id).sort(), [id, other]);
    const env = { APEX_FAKE_MODE: "copies", APEX_FAKE_CLONE: `${url} ${id}` };
    // Twice: the clone is there the second time, and works only with the copy.
    for (let i = 0; i < 2; i++) {
      const { info, output } = await run(provider, "copies", { ...session("borrows"), env, repositories: [id] });
      assert.equal(info.ok, true, output);
      assert.match(output, new RegExp(`got ${id}\n`));
      assert.match(output, /borrowed: 0 objects, 0 kilobytes, clean, [1-9]\d* commits/);
      assert.match(output, /refused EROFS/);
    }
    for (const each of [id, other]) await store.remove(each);
    await provider.sessionData!.apply([{ sessionId: "borrows", action: "delete" }]);
    assert.deepEqual((await listVolumes(engine, owner)).filter((name) => name.includes("-repository-")), []);
  });

  test("a second provider beside a run of the first, and one that is given up", async () => {
    const sleeping = await provider.create({ runId: "sleeping", attempt: 1, owner: owner.workerId, env: { APEX_FAKE_MODE: "sleep" }, runToken: TOKEN, timeoutMs: 300_000 }, never);
    const second = await start({ cpus: 1 });
    assert.match((await run(second, "relay")).output, /hello 200/);
    await second.close!();
    for (const ms of [50, 300, 1_000, 2_000]) {
      const abort = new AbortController();
      const making = start({ cpus: 2 }, abort.signal);
      setTimeout(() => abort.abort(), ms);
      await making.then((made) => made.close!(), () => {});
    }
    const { stdout } = await engine.run(["ps", "--all", ...ownerFilters(owner), "--filter", "label=build.apex.role=helper", "--format", "{{.Names}}"]);
    assert.equal(stdout.trim(), "");
    let ended = false;
    void sleeping.exited.then(() => (ended = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(ended, false);
    await sleeping.destroy();
  });

  test("what sandboxes left: images go, session files are listed, packed and deleted", { skip: !existsSync(SANDBOX_CODE) && "provider-boxlite isn't built" }, async () => {
    const { home, files } = sandboxVolumes(owner);
    await createVolume(engine, owner, home, volumeLabels("sandbox-home"));
    await createVolume(engine, owner, files, volumeLabels("sandbox-files"));
    await engine.run(["run", "--rm", "--user", "0:0", "--volume", `${files}:/x`, "--entrypoint", "sh", STAND_IN, "-c", "mkdir -p /x/live/boxed && echo hello > /x/live/boxed/file"]);
    // A new one, which hasn't looked yet.
    const made = await start();
    try {
      const boxed = async () => (await made.sessionData!.list()).find((item) => item.sessionId === "boxed");
      for (let tries = 0; tries < 60 && !(await boxed()); tries++) await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal((await boxed())?.state, "ready");
      await made.sessionData!.apply([{ sessionId: "boxed", action: "compact" }]);
      assert.equal((await boxed())?.state, "compacted");
      await made.sessionData!.apply([{ sessionId: "boxed", action: "delete" }]);
      await made.images!.prune(new Set());
      assert.deepEqual((await listVolumes(engine, owner)).filter((name) => name === home || name === files), []);
    } finally {
      await made.close!();
    }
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
    assert.ok(data.freeBytes!()! > 0);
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
    writeFileSync(path.join(checkout, "Dockerfile"), `FROM ${STAND_IN}
RUN echo made > /made
RUN git init -q /workspace/web && cd /workspace/web && touch file && git add file && touch -d 2020-02-02T02:02:02Z output \\
 && mkdir -p /opt/apex-workspace && mv /workspace/web /opt/apex-workspace/web
ENV FROM_DOCKERFILE=yes
`);
    const images = provider.images!;
    let text = "";
    const hooks = { log: (piece: string) => void (text += piece) };
    const request = { id: "img_real", kind: "dockerfile" as const, directory: checkout, dockerfile: "Dockerfile", context: ".", commit: "c1" };
    await images.prepare(request, hooks, never);
    assert.match(text, /made/);
    assert.match(text, /New clones of web start from \/opt\/apex-workspace\/web\./);
    assert.doesNotMatch(text, /Warning:/);
    assert.equal((await images.list())[0]!.commit, "c1");
    // Build tools go by the times of files.
    assert.match((await run(provider, "prepared", { imageId: "img_real" })).output, /ready: web, made 2020-02-02T02:02:02\.000Z/);
    await assert.rejects(images.prepare({ id: "img_alpine", kind: "registry", image: "alpine:3" }, hooks, never), /Alpine/);
    await images.prune(new Set());
    assert.deepEqual(await images.list(), []);
    assert.ok(await inspectImage(engine, STAND_IN), "only its own images are deleted");
  });

  test("images: from scratch repeats every step, and later builds go on from there", async () => {
    const checkout = path.join(folder, "scheduled");
    mkdirSync(checkout);
    // The step in a stage of its own is one that no image stands on.
    writeFileSync(
      path.join(checkout, "Dockerfile"),
      `FROM ${BASE} AS ahead\nRUN date +%s%N > /ahead\nFROM ${BASE}\nRUN apt-get update && apt-get install -y git && date +%s%N > /own\nCOPY --from=ahead /ahead /ahead\n`
    );
    const images = provider.images!;
    const build = async (id: string, fresh: boolean) => {
      await images.prepare(
        { id, kind: "dockerfile", directory: checkout, dockerfile: "Dockerfile", context: ".", commit: "c1", fresh },
        { log: () => {} },
        never
      );
      const { stdout } = await engine.run(["run", "--rm", "--entrypoint", "cat", `localhost/${prefixOf(owner)}:${id}`, "/ahead", "/own"]);
      return stdout.trim().split(/\s+/);
    };
    const first = await build("img_first", false);
    assert.deepEqual(await build("img_first", false), first, "the cache has every step");
    const fresh = await build("img_fresh", true);
    assert.ok(fresh.every((stamp, index) => stamp !== first[index]), "none is from the cache");
    await images.prune(new Set(["img_fresh"]));
    // Podman's older steps can't be told apart through Docker's client (docs/runtimes.md §3).
    if (!isPodman(engine) || engine.name === "podman") assert.deepEqual(await build("img_fresh", false), fresh);
    await images.prune(new Set());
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
      const end = Date.now() + 30_000;
      while (!withGpu.gpuPercents!() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(withGpu.gpuPercents!()?.every((percent) => percent >= 0 && percent <= 100), "how busy it is");
    } finally {
      await withGpu.close!();
    }
  });
});
