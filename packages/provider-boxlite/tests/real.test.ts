// A real box: BoxLite in the helper container, through Docker or Podman. Needs
// `/dev/kvm`, and builds a small image in the place of ApexBuild's.
//
//   npm run build -w @apex/provider-boxlite
//   APEX_REAL_KVM=1 npm test -w @apex/provider-boxlite
//
// APEX_REAL_ENGINE=podman takes Podman. .github/workflows/runtimes-kvm.yml runs it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { defaultWorkerSettings } from "@apex/protocol/worker-settings";
import type { SandboxProvider } from "@apex/provider";
import { type ContainerEngine, EngineError, type EngineProviderOptions } from "@apex/provider/engine";

import { createBoxliteProvider } from "../src/index.ts";
import { never, session, spec, until } from "./harness.ts";

const skip = process.env.APEX_REAL_KVM === "1" ? false : "set APEX_REAL_KVM=1 on a machine with /dev/kvm and Docker";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const modules = path.join(root, "../../node_modules/@boxlite-ai");
const command = process.env.APEX_REAL_ENGINE === "podman" ? "podman" : "docker";
const IMAGE = "localhost/apexbuild-boxlite-test:latest";
const MEMORY_MIB = 1024;

/** The engine's command line. provider-container has the real one. */
const engine: ContainerEngine = {
  name: command,
  version: "test",
  rootless: false,
  run: (args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], signal: options.signal, timeout: options.timeoutMs ?? 60_000 });
      const out = { stdout: "", stderr: "" };
      for (const name of ["stdout", "stderr"] as const) {
        child[name].setEncoding("utf8").on("data", (text: string) => {
          out[name] += text;
          options.onOutput?.(text);
        });
      }
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(new EngineError(`${command} ${args[0]} failed: ${out.stderr}`, code, out.stderr))));
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }),
  start: (args) => {
    const child = spawn(command, args, { stdio: "pipe" });
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited: new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal }))),
      kill: () => void child.kill("SIGKILL"),
    };
  },
};

const asked: string[] = [];
const server = createServer((request, response) => {
  asked.push(request.url!);
  response.end("{}");
});
const workerId = `test-${process.pid}`;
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
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap ca-certificates tini && mkdir -p /app/agents
COPY host /app/boxlite
COPY modules /app/boxlite/node_modules/@boxlite-ai
RUN cp /usr/bin/tini-static /app/boxlite/guest/init
COPY index.js /app/runner/index.js
RUN echo '{"type":"module"}' > /app/runner/package.json
USER node
`,
  );
  execFileSync(command, ["build", "--tag", IMAGE, context], { stdio: "inherit" });
  rmSync(context, { recursive: true, force: true });

  // On every address, so that only the rules keep a box from it.
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  options = {
    engine,
    installId: "test",
    workerId,
    apexImage: IMAGE,
    settings: { ...defaultWorkerSettings("server"), sandbox: true, cpus: 1.5, memoryMib: MEMORY_MIB },
    backendUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    env: {},
    log: (...args) => console.log(...args),
  };
  provider = await createBoxliteProvider(options);
}, { timeout: 15 * 60_000 });

after(async () => {
  if (skip) return;
  await provider?.close?.();
  server.closeAllConnections();
  server.close();
  const filter = ["--filter", `label=build.apex.worker=${workerId}`];
  const { stdout: left } = await engine.run(["ps", "--all", "--quiet", ...filter]);
  const { stdout: volumes } = await engine.run(["volume", "ls", "--quiet", ...filter]);
  for (const name of volumes.split("\n").filter(Boolean)) await engine.run(["volume", "rm", name]);
  assert.equal(left.trim(), "", "close() left the helper");
});

async function report(more: Parameters<typeof spec>[1] = {}, targets: string[] = []) {
  const sandbox = await provider.create(spec("", { ...more, env: { TEST_MODE: "report", TEST_TARGETS: targets.join(" ") } }), never());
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
  assert.equal(found.relayOther, 404);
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
