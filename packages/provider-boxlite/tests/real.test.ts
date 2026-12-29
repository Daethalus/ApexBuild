// A real box: BoxLite in the helper container, through Docker or Podman. Needs
// `/dev/kvm`, and builds a small image in the place of ApexBuild's.
//
//   npm run build -w @apex/provider-boxlite
//   APEX_REAL_KVM=1 npm test -w @apex/provider-boxlite
//
// APEX_REAL_ENGINE=podman takes Podman. .github/workflows/runtimes.yml runs it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { defaultWorkerSettings } from "@apex/protocol/worker-settings";
import type { SandboxProvider } from "@apex/provider";
import type { ContainerEngine, EngineProviderOptions } from "@apex/provider/engine";
import { createContainerProvider, detect, listVolumes, removeVolume } from "@apex/provider-container";

import { printEngine, printState } from "../../provider-container/tests/real-help.ts";
import { createBoxliteProvider } from "../src/index.ts";
import { never, session, spec, until } from "./harness.ts";

const skip = process.env.APEX_REAL_KVM === "1" ? false : "set APEX_REAL_KVM=1 on a machine with /dev/kvm and Docker";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const modules = path.join(root, "../../node_modules/@boxlite-ai");
const command = process.env.APEX_REAL_ENGINE === "podman" ? "podman" : "docker";
const IMAGE = "localhost/apexbuild-boxlite-test:latest";
const MEMORY_MIB = 1024;

const asked: string[] = [];
const server = createServer((request, response) => {
  asked.push(request.url!);
  response.end("{}");
});
const owner = { installId: "test", workerId: `test-${process.pid}-${Date.now()}` };
let engine: ContainerEngine;
let provider: SandboxProvider;
let options: EngineProviderOptions;

before(async () => {
  if (skip) return;
  assert.ok(existsSync(path.join(root, "dist/host/daemon.js")), "Run `npm run build -w @apex/provider-boxlite` first.");
  const context = mkdtempSync(path.join(tmpdir(), "apex-boxlite-image-"));
  cpSync(path.join(root, "dist/host"), path.join(context, "host"), { recursive: true });
  cpSync(modules, path.join(context, "modules"), { recursive: true });
  cpSync(path.join(root, "tests/fixtures/real-runner.js"), path.join(context, "index.js"));
  // What README.md proposes for the root Dockerfile, without the rest of it.
  writeFileSync(
    path.join(context, "Dockerfile"),
    `FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap ca-certificates git tini
COPY host /app/boxlite
COPY modules /app/boxlite/node_modules/@boxlite-ai
RUN cp /usr/bin/tini-static /app/boxlite/guest/init
COPY index.js /app/runner/index.js
ENV APEX_RUNNER_ENTRY=/app/runner/index.js
RUN echo '{"type":"module"}' > /app/runner/package.json
USER node
`,
  );
  execFileSync(command, ["build", "--tag", IMAGE, context], { stdio: "inherit" });
  rmSync(context, { recursive: true, force: true });

  const log = (...args: unknown[]) => console.log(...args);
  const detected = await detect({ engine: command, apexImage: IMAGE, release: null, env: process.env, log });
  console.log(JSON.stringify(detected.capabilities, null, 2));
  assert.ok(detected.engine, "the engine doesn't answer");
  engine = detected.engine;
  await printEngine(engine);
  assert.ok(detected.capabilities.sandbox.available, detected.capabilities.sandbox.reason);
  const certificates = path.join(mkdtempSync(path.join(tmpdir(), "apex-ca-")), "company.pem");
  writeFileSync(certificates, "company\n");

  // On every address, so that only the rules keep a box from it.
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  options = {
    engine,
    ...owner,
    apexImage: IMAGE,
    settings: { ...defaultWorkerSettings("server"), sandbox: true, cpus: 1.5, memoryMib: MEMORY_MIB },
    backendUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    env: { NODE_EXTRA_CA_CERTS: certificates },
    log,
  };
  provider = await createBoxliteProvider(options);
}, { timeout: 15 * 60_000 });

afterEach(async (context) => {
  // The helper's log is where BoxLite says what is wrong.
  if (engine && !(context as { passed?: boolean }).passed) await printState(engine, owner, context.name);
});

after(async () => {
  if (skip) return;
  await provider?.close?.();
  server.closeAllConnections();
  server.close();
  if (!engine) return;
  const { stdout: left } = await engine.run(["ps", "--all", "--filter", `label=build.apex.worker=${owner.workerId}`]);
  for (const name of await listVolumes(engine, owner)) await removeVolume(engine, owner, name);
  assert.equal(left.trim().split("\n").length, 1, `close() left containers:\n${left}`);
});

async function report(more: Parameters<typeof spec>[1] = {}, targets: string[] = [], from = provider) {
  const sandbox = await from.create(spec("", { ...more, env: { TEST_MODE: "report", TEST_TARGETS: targets.join(" ") } }), never());
  const info = await sandbox.exited;
  assert.equal(info.ok, true, info.reason);
  const found = JSON.parse(sandbox.output!().trim().split("\n").at(-1)!);
  console.log(found);
  await sandbox.destroy();
  return found;
}

test("a box runs the runner with its own kernel, size and files", { skip }, async () => {
  const found = await report(session("s-files"));
  assert.notEqual(found.kernel, execFileSync("uname", ["-r"], { encoding: "utf8" }).trim());
  assert.ok(found.memoryMib > MEMORY_MIB * 0.8 && found.memoryMib <= MEMORY_MIB, `${found.memoryMib} MiB`);
  assert.equal(found.uid, 0);
  assert.equal(found.cwd, "/workspace");
  assert.equal(found.tokenLength, "s3cret-run-token".length);
  assert.equal(found.tokenInEnvironment, false);
  assert.equal(found.script, "ran");
  assert.notEqual(found.runtimeWritable, true);
  assert.equal(found.certificates, "company");
});

test("a box reaches the internet and the relay, and nothing else", { skip }, async () => {
  const { port } = server.address() as AddressInfo;
  const own = Object.values(networkInterfaces()).flat().filter((entry) => entry?.family === "IPv4").map((entry) => entry!.address);
  const targets = [
    ...own.map((address) => `http://${address}:${port}/direct`),
    `http://host.docker.internal:${port}/direct`,
    // The metadata of cloud machines; GitHub's runners have one.
    "http://169.254.169.254/",
    "http://127.0.0.1:7080/api/runner/x",
    "http://192.168.127.1/",
  ];
  const before = asked.length;
  const found = await report({}, targets);
  assert.equal(found.relay, 200);
  assert.equal(found.relayOther, 403);
  assert.notEqual(found.internet, null);
  assert.equal(found.dns, true);
  for (const [target, status] of Object.entries(found.blocked)) assert.equal(status, null, `${target} answered`);
  assert.deepEqual(asked.slice(before), ["/api/runner/runs/r1"]);
});

test("a session's files outlive its boxes, also packed", { skip }, async () => {
  assert.equal((await report(session("s-two"))).notes.length, 1);
  assert.equal((await report(session("s-two"))).notes.length, 2);
  await provider.sessionData!.apply([{ sessionId: "s-two", action: "compact" }]);
  assert.equal((await provider.sessionData!.list()).find((item) => item.sessionId === "s-two")!.state, "compacted");
  const found = await report(session("s-two"));
  assert.equal(found.notes.length, 3);
  assert.equal(found.modeKept, "755");
  await provider.sessionData!.apply([{ sessionId: "s-two", action: "delete" }]);
  assert.ok(!(await provider.sessionData!.list()).some((item) => item.sessionId === "s-two"));
});

test("a clone borrows from a copy, which the box can't change", { skip }, async () => {
  const url = "https://github.com/octocat/Hello-World.git";
  const ids = ["a", "b", "c", "d", "e"].map((letter) => `${letter.repeat(8)}-0000-4000-8000-000000000001`);
  const store = provider.repositories!;
  for (const id of ids) await store.update({ id, url, auth: null }, never());
  assert.deepEqual((await store.list()).map(({ id }) => id).sort(), ids);
  // More of them than a VM could have directories.
  const given = ids.slice(0, 4);
  for (let i = 0; i < 2; i++) {
    const sandbox = await provider.create(spec("", { ...session("s-borrows"), repositories: given, env: { TEST_MODE: "copies", TEST_TARGETS: `${url} ${ids[1]}` } }), never());
    const info = await sandbox.exited;
    assert.equal(info.ok, true, info.reason);
    const { commits, ...found } = JSON.parse(sandbox.output!().trim().split("\n").at(-1)!);
    assert.ok(commits > 0);
    assert.deepEqual(found, { copies: given, objects: "0 objects, 0 kilobytes", status: "", writable: [] });
    await sandbox.destroy();
  }
  await store.remove(ids[0]);
  assert.equal((await store.list()).length, 4);
});

test("a box can use more files than a large project has", { skip }, async () => {
  const sandbox = await provider.create(spec("", { ...session("s-many"), env: { TEST_MODE: "many-files", TEST_TARGETS: "80000" } }), never());
  const info = await sandbox.exited;
  assert.equal(info.ok, true, info.reason);
  const found = JSON.parse(sandbox.output!().trim().split("\n").at(-1)!);
  await sandbox.destroy();
  assert.deepEqual(found, { used: 80_000, errors: {} });
});

test("a box ends at its deadline, when it is stopped and when its memory is gone", { skip }, async () => {
  const late = await provider.create(spec("", { timeoutMs: 3_000, env: { TEST_MODE: "sleep" } }), never());
  assert.match((await late.exited).reason!, /time limit/);
  const stopped = await provider.create(spec("", { env: { TEST_MODE: "sleep" } }), never());
  await until("its output", () => stopped.output!().includes("sleeping"));
  await stopped.destroy();
  assert.equal((await stopped.exited).ok, false);
  const greedy = await provider.create(spec("", { env: { TEST_MODE: "memory" } }), never());
  assert.match((await greedy.exited).reason!, /MiB of memory/);
});

test("a second provider starts without converting the image again", { skip }, async () => {
  await provider.close!();
  const begun = Date.now();
  const lines: string[] = [];
  provider = await createBoxliteProvider({ ...options, log: (...args) => void lines.push(args.join(" ")) });
  console.log(`Ready again after ${Date.now() - begun} ms.`);
  assert.ok(!lines.some((line) => /Converting/.test(line)));
  assert.equal((await report(session("s-files"))).notes.length, 2);
});

test("a sandbox that is given up while it starts leaves nothing", { skip }, async () => {
  await provider.close!();
  for (const ms of [500, 3_000]) {
    const abort = new AbortController();
    const making = createBoxliteProvider({ ...options, signal: abort.signal });
    setTimeout(() => abort.abort(), ms);
    const begun = Date.now();
    await making.then((made) => made.close!(), (error) => console.log(`Given up after ${Date.now() - begun} ms: ${error.message}`));
    const { stdout } = await engine.run(["ps", "--all", "--quiet", "--filter", `label=build.apex.worker=${owner.workerId}`]);
    assert.equal(stdout.trim(), "");
  }
  provider = await createBoxliteProvider(options);
  assert.equal((await report()).relay, 200);
});

test("sandbox → container → sandbox, with a box still running", { skip }, async () => {
  const sleeping = await provider.create(spec("", { env: { TEST_MODE: "sleep" } }), never());
  const containers = await createContainerProvider({ ...options, settings: { ...options.settings, sandbox: false } });
  try {
    await containers.images!.prune(new Set());
    const inContainer = await report(session("s-files"), [], containers);
    assert.equal(inContainer.kernel, execFileSync("uname", ["-r"], { encoding: "utf8" }).trim());
    assert.equal(inContainer.notes.length, 1, "not the sandbox's files");
    assert.ok(sleeping.output!().includes("sleeping"));
    await sleeping.destroy();
    await provider.close!();
    // Now the sandboxes' files are the container provider's to look after.
    const both = async () => (await containers.sessionData!.list()).filter((item) => item.sessionId === "s-files" && item.state === "ready").length === 2;
    await until("the sandboxes' files", both);
    await containers.sessionData!.apply([{ sessionId: "s-files", action: "delete" }]);
    await containers.images!.prune(new Set());
    assert.deepEqual((await listVolumes(engine, owner)).filter((name) => name.includes("-sandbox-home")), []);
    // From nothing again: the image is converted anew.
    provider = await createBoxliteProvider(options);
    assert.equal((await report(session("s-files"))).notes.length, 1);
  } finally {
    await containers.close!();
  }
});
