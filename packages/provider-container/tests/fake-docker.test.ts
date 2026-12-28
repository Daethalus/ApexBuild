// The `docker` command the end-to-end tests use, through the real adapter.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { defaultWorkerSettings } from "@apex/protocol/worker-settings";

import { detect } from "../src/detect.ts";
import { createContainerProvider } from "../src/provider.ts";
import { FakeDocker, optionProblem } from "./fake-docker.ts";
import { never, OWNER, spec, TOKEN } from "./helpers.ts";

const app = { runner: path.join(import.meta.dirname, "fixtures/app/runner") };

async function newDocker(t: TestContext) {
  const docker = new FakeDocker({ app });
  t.after(() => docker.cleanup());
  await docker.up();
  const env = { PATH: `${docker.bin}:${process.env.PATH}`, HOME: process.env.HOME, ANTHROPIC_API_KEY: "sk-secret" };
  const look = () => detect({ engine: "auto", apexImage: null, release: null, env, log: () => {} });
  return { docker, env, look };
}

test("an option the real client doesn't have is refused", () => {
  assert.equal(optionProblem(["create", "--name", "x", "--init", "image", "--anything"]), null);
  assert.equal(optionProblem(["create", "--gpu", "all", "image"]), "unknown flag: --gpu");
  assert.equal(optionProblem(["rm", "--force", "--time", "0", "x"]), "unknown flag: --time", "Podman's");
  assert.match(optionProblem(["create", "--cpus", "two", "image"])!, /invalid argument/);
  assert.match(optionProblem(["volumes", "ls"])!, /is not a docker command/);
});

test("detection: a daemon that stops and comes back, no command at all, devices", async (t) => {
  const { docker, look } = await newDocker(t);
  assert.deepEqual((await look()).capabilities.docker, { available: true, detail: "29.1.3" });
  assert.match((await look()).capabilities.sandbox.reason!, /no \/dev\/kvm/);
  assert.match((await look()).capabilities.podman.reason!, /isn't installed/);
  docker.kvm = true;
  docker.gpus = ["NVIDIA A", "NVIDIA A"];
  assert.deepEqual((await look()).capabilities.sandbox, { available: true });
  assert.deepEqual((await look()).capabilities.gpu, { available: true, detail: "2 × NVIDIA A" });
  await docker.down();
  assert.match((await look()).capabilities.docker.reason!, /its service doesn't answer/);
  await docker.up();
  assert.ok((await look()).engine);
  docker.installed = false;
  assert.match((await look()).capabilities.docker.reason!, /isn't installed/);
});

test("a run, and an image from a Dockerfile, through the real command line adapter", async (t) => {
  const { docker, env, look } = await newDocker(t);
  const { engine, apexImage } = await look();
  const provider = await createContainerProvider({
    engine: engine!, ...OWNER, apexImage, settings: defaultWorkerSettings("server"), backendUrl: "http://127.0.0.1:9", env, log: () => {},
  });
  t.after(() => provider.close?.());
  const directory = mkdtempSync(path.join(tmpdir(), "apex-context-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const build = (dockerfile: string, log: (text: string) => void = () => {}) => {
    writeFileSync(path.join(directory, "Dockerfile"), dockerfile);
    return provider.images!.prepare(
      { id: "img_1", kind: "dockerfile", directory, dockerfile: "Dockerfile", context: ".", commit: "c0ffee" },
      { log },
      never
    );
  };
  docker.engine.registry.set("docker.io/library/debian:13", { env: { BASE: "debian" } });
  let log = "";
  await build("FROM debian:13\nENV MADE=here\nCOPY Dockerfile /\nRUN echo hello from the build\n", (text) => (log += text));
  assert.match(log, /hello from the build/);
  await assert.rejects(build("FROM debian:13\nRUN exit 3\n"), /did not complete successfully: exit code: 3/);
  await assert.rejects(build("FROM nothing:1\n"), /not found/);

  const run = await provider.create(spec("exit", { imageId: "img_1", session: { id: "s1", kind: "chat" as never } }), never);
  assert.deepEqual(await run.exited, { ok: true, exitCode: 0 });
  await run.destroy();
  const { readFileSync } = await import("node:fs");
  const seen = JSON.parse(readFileSync(path.join(docker.files("s1")!, "seen.json"), "utf8"));
  assert.deepEqual([seen.env.BASE, seen.env.MADE, seen.token], ["debian", "here", TOKEN]);
  assert.ok([...docker.inputs.values()].some((input) => input.includes(TOKEN)));
  assert.ok(!JSON.stringify(docker.engine.calls).includes(TOKEN));
  assert.equal(docker.clientEnv.ANTHROPIC_API_KEY, undefined);
});
