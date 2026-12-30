import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { EngineError, type ContainerEngine } from "@apex/provider/engine";

import { detect, type DetectInternals, type DetectOptions } from "../src/detect.ts";
import { CliEngine, clientEnv, failureText } from "../src/engine.ts";
import { NOT_A_CONTAINER, until } from "./helpers.ts";

type Answers = Record<string, string | EngineError>;
const refused = (stderr: string, code: number | null = 1) => new EngineError(failureText(stderr), code, stderr);
const DOCKER = {
  "version": JSON.stringify({ Server: { Version: "29.1.3", Platform: { Name: "Docker Engine - Community" }, Components: [{ Name: "Engine", Version: "29.1.3" }] } }),
  "info": JSON.stringify({ OSType: "linux", OperatingSystem: "Ubuntu", SecurityOptions: ["name=rootless"] }),
};
const APEX = JSON.stringify([{ Id: "sha256:apex", Config: { Env: ["APEX_RUNNER_ENTRY=/app/runner/index.js"] } }]);
const absent = (name: string) => new EngineError(`The ${name} command isn't installed.`, 127, "");

/** Engines that answer by the start of the command; `run` by its device. */
function look(docker: Answers | EngineError, podman: Answers | EngineError, options: Partial<DetectOptions> = {}, internals: DetectInternals = {}) {
  const make: DetectInternals["make"] = (made) => {
    const answers = made.name === "docker" ? docker : podman;
    return {
      ...made, version: made.version ?? "", rootless: made.rootless ?? false,
      async run(args: readonly string[]) {
        if (answers instanceof EngineError) throw answers;
        const line = args.join(" ");
        const key = Object.keys(answers).find((each) => line.includes(each));
        const answer = key === undefined ? refused(`Error: No such image: ${args.at(-1)}`) : answers[key]!;
        if (typeof answer !== "string") throw answer;
        return { stdout: answer, stderr: "" };
      },
      start: () => assert.fail("not used"),
    } as ContainerEngine;
  };
  return detect({ engine: "auto", apexImage: null, release: null, env: {}, log: () => {}, ...options }, { make, platform: "linux", self: NOT_A_CONTAINER, ...internals });
}

test("Docker with everything", async () => {
  const { capabilities, engine, apexImage } = await look({ "/dev/kvm": "", "--gpus all": "NVIDIA GeForce RTX 3090\nNVIDIA GeForce RTX 3090\n", "image inspect apexbuild:dev": APEX, ...DOCKER }, absent("podman"));
  assert.equal(apexImage, "apexbuild:dev");
  assert.deepEqual([engine?.name, engine?.version, engine?.rootless, engine?.server, engine?.desktop], ["docker", "29.1.3", true, "docker", false]);
  assert.deepEqual(capabilities.docker, { available: true, detail: "29.1.3" });
  assert.match(capabilities.podman.reason!, /isn't installed/);
  assert.equal(capabilities.sandbox.available, true);
  assert.deepEqual(capabilities.gpu, { available: true, detail: "2 × NVIDIA GeForce RTX 3090" });
});

test("no engine, and each reason", async () => {
  const nothing = await look(absent("docker"), absent("podman"));
  assert.equal(nothing.engine, null);
  assert.match(nothing.capabilities.sandbox.reason!, /Needs Docker or Podman/);
  const reason = async (stderr: string, platform = "linux") => (await look(refused(stderr), absent("podman"), {}, { platform })).capabilities.docker.reason!;
  assert.match(await reason("permission denied while trying to connect to the Docker daemon socket"), /docker group/);
  assert.match(await reason("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"), /systemctl start docker/);
  assert.match(await reason("failed to connect to the docker API at npipe:////./pipe/docker_engine; The system cannot find the file specified.", "win32"), /Start Docker Desktop/);
  assert.match((await look(new EngineError("docker version didn't finish within 10 s.", null, ""), absent("podman"))).capabilities.docker.reason!, /doesn't answer/);
  assert.match((await look({ ...DOCKER, info: JSON.stringify({ OSType: "windows" }) }, absent("podman"))).capabilities.docker.reason!, /Linux containers/);
});

test("what gives no answer in time is slow, what is refused isn't", async () => {
  const late = (what: string) => new EngineError(`docker ${what} didn't finish within 30 s.`, null, "");
  const all = { "/dev/kvm": "", "--gpus all": "NVIDIA GeForce RTX 3090\n", "image inspect apexbuild:dev": APEX, ...DOCKER };
  assert.equal((await look(all, absent("podman"))).slow, undefined);
  assert.deepEqual((await look({ ...all, "/dev/kvm": late("run"), "--gpus all": late("run") }, absent("podman"))).slow, ["sandbox", "gpu"]);
  assert.deepEqual((await look({ ...all, version: late("version") }, absent("podman"))).slow, ["docker"]);
  assert.deepEqual((await look(late("version"), late("info"))).slow, ["docker", "podman"]);
  assert.equal((await look(refused("Cannot connect to the Docker daemon"), absent("podman"))).slow, undefined);
  assert.equal((await look({ ...all, "--gpus all": refused("unknown runtime nvidia") }, absent("podman"))).slow, undefined);
});

test("Podman behind Docker's client counts as Podman; podman-docker isn't Docker", async () => {
  const behind = { ...DOCKER, version: JSON.stringify({ Server: { Version: "4.9.3", Components: [{ Name: "Podman Engine", Version: "4.9.3" }] } }) };
  const { engine, capabilities } = await look(behind, absent("podman"), { engine: "podman" });
  assert.deepEqual([engine?.name, engine?.server], ["docker", "podman"]);
  assert.equal(capabilities.podman.available, true);
  const PODMAN = { "info --format json": JSON.stringify({ host: { serviceIsRemote: false, security: { rootless: true } }, version: { Version: "5.4.0" } }) };
  const shim = await look({ version: '{"Client":{}}' }, PODMAN);
  assert.equal(shim.engine?.name, "podman");
  assert.equal(shim.engine?.rootless, true);
  assert.match(shim.capabilities.docker.reason!, /Podman's/);
  for (const Version of ["3.4.4", "4.3.1"]) {
    assert.match((await look(absent("docker"), { "info --format json": JSON.stringify({ version: { Version } }) })).capabilities.podman.reason!, /too old/);
    const server = JSON.stringify({ Server: { Version, Components: [{ Name: "Podman Engine", Version }] } });
    assert.match((await look({ ...DOCKER, version: server }, absent("podman"))).capabilities.docker.reason!, /too old/);
  }
  assert.equal((await look(DOCKER, PODMAN, { engine: "podman" })).engine?.name, "podman");
});

test("without ApexBuild's image nothing is pulled, and what isn't known is said", async () => {
  const { capabilities } = await look(DOCKER, absent("podman"));
  assert.match(capabilities.sandbox.reason!, /Not known yet/);
  assert.match(capabilities.gpu.reason!, /Not known yet/);
  assert.deepEqual([capabilities.sandbox.unknown, capabilities.gpu.unknown], [true, true]);
  const listed = await look({ ...DOCKER, info: JSON.stringify({ OSType: "linux", Runtimes: { nvidia: {}, runc: {} } }) }, absent("podman"));
  assert.match(listed.capabilities.gpu.detail!, /Not tried yet/);
});

test("why there is no KVM or GPU", async () => {
  const base = { "image inspect apexbuild:dev": APEX, ...DOCKER };
  const kvm = refused('docker: Error response from daemon: error gathering device information while adding custom device "/dev/kvm": no such file or directory');
  const gpu = (text: string) => look({ "/dev/kvm": kvm, "--gpus": refused(text), ...base }, absent("podman"));
  const first = await gpu('docker: Error response from daemon: could not select device driver "" with capabilities: [[gpu]].');
  assert.match(first.capabilities.sandbox.reason!, /has no \/dev\/kvm/);
  assert.match(first.capabilities.gpu.reason!, /Container Toolkit/);
  assert.match((await gpu("Failed to initialize NVML: Driver/library version mismatch")).capabilities.gpu.reason!, /Restart/);
  assert.match((await gpu('exec: "nvidia-smi": executable file not found in $PATH')).capabilities.gpu.reason!, /no NVIDIA driver/);
  assert.match((await look({ "/dev/kvm": kvm, ...base }, absent("podman"), {}, { platform: "darwin" })).capabilities.sandbox.reason!, /on a Mac there is none/);
  const denied = refused("/bin/sh: 1: cannot create /dev/kvm: Permission denied");
  assert.match((await look({ "/dev/kvm": denied, ...base }, absent("podman"))).capabilities.sandbox.reason!, /setfacl/);
});

test("ApexBuild's image: the override, this container's, the release's, the checkout's", async () => {
  const id = "a".repeat(64);
  const self = { platform: "linux", hostname: "x", read: async (file: string) => (file === "/proc/self/mountinfo" ? `1 2 8:1 /var/lib/docker/containers/${id}/hostname /etc/hostname rw - ext4 x rw` : "") };
  const container = JSON.stringify([{ Id: id, Image: "sha256:mine", State: { Running: true } }]);
  const inside = { "container inspect": container, "image inspect sha256:mine": APEX, ...DOCKER };
  assert.equal((await look(inside, absent("podman"), { release: "1.2.3" }, { self })).apexImage, "sha256:apex");
  assert.equal((await look(inside, absent("podman"), { apexImage: "my/image" }, { self })).apexImage, "my/image");
  // A development container, from another image.
  const other = { ...inside, "image inspect sha256:mine": JSON.stringify([{ Id: "sha256:node" }]) };
  assert.equal((await look(other, absent("podman"), {}, { self })).apexImage, "apexbuild:dev");
  assert.equal((await look(DOCKER, absent("podman"), { release: "1.2.3" })).apexImage, "ghcr.io/daethalus/apexbuild:1.2.3");
  // A machine that runs containers sees their folders, but not as its own /etc/hostname.
  const host = { ...self, read: async () => `1 2 0:5 / /var/lib/docker/containers/${id}/mounts/shm rw - tmpfs shm rw` };
  assert.equal((await look(inside, absent("podman"), {}, { self: host })).apexImage, "apexbuild:dev");
});

test("the line of an error that says why", () => {
  assert.equal(failureText('time="2026-12-28T03:30:59Z" level=warning msg="Using rootless"\ntime="2026-12-28T03:30:59Z" level=error msg="no \\"x\\" here"\n'), 'no "x" here');
  assert.equal(failureText("docker: Error response from daemon: it broke.\n\nRun 'docker run --help' for more information\n"), "it broke.");
  assert.equal(failureText("#5 0.1 step\nERROR: failed to solve: exit code: 1\n"), "failed to solve: exit code: 1");
});

test("detect never rejects", async () => {
  const { engine, capabilities } = await look({ version: "not json", info: "" }, { "info --format json": "[]" });
  assert.equal(engine, null);
  assert.equal(capabilities.docker.available, false);
});

test("the command line: no shell, output, input, codes, timeouts, abort, a missing command", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "apex-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "client.mjs");
  writeFileSync(
    script,
    `const [command, ...rest] = process.argv.slice(2);
if (command === "echo") { let text = ""; for await (const chunk of process.stdin) text += chunk; console.log(JSON.stringify({ rest, text, env: process.env })); }
if (command === "fail") { console.error("Error response from daemon: it broke"); process.exit(9); }
if (command === "hang") { console.log("hanging"); setInterval(() => {}, 1000); }`
  );
  const engine = new CliEngine({ name: "docker", env: { PATH: process.env.PATH, APEX_WORKER_TOKEN: "secret", OPENAI_API_KEY: "secret" }, command: process.execPath, prefix: [script] });
  const said = JSON.parse((await engine.run(["echo", "$(id); a b", "'"], { input: "hello" })).stdout);
  assert.deepEqual([said.rest, said.text], [["$(id); a b", "'"], "hello"]);
  assert.equal(JSON.stringify(said.env).includes("secret"), false);
  await assert.rejects(engine.run(["fail"]), (error: EngineError) => error.code === 9 && error.message === "it broke");
  await assert.rejects(engine.run(["hang"], { timeoutMs: 300 }), /didn't finish/);
  const abort = new AbortController();
  let printed = "";
  const hanging = engine.run(["hang"], { signal: abort.signal, onOutput: (text) => (printed += text) });
  await until("it hangs", () => printed !== "");
  abort.abort();
  await assert.rejects(hanging, /was stopped/);
  const process_ = engine.start(["hang"]);
  await new Promise((resolve) => process_.stdout.once("data", resolve));
  process_.kill();
  assert.equal((await process_.exited).signal, "SIGKILL");
  await assert.rejects(new CliEngine({ name: "podman", env: {}, command: "/no/such/podman" }).run(["info"]), (error: EngineError) => error.code === 127);
  assert.match(clientEnv({ PATH: "/bin", HOME: "/Users/me" }, "darwin").PATH!, /Docker\.app/);
});
