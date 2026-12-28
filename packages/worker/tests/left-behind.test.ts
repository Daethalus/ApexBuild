// What a worker made with Docker and no longer uses, through the real provider
// source and a fake `docker` command: found, tidied, and left to a provider that
// is made there again.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { defaultWorkerSettings } from "@apex/protocol/worker-settings";
import type { ContainerEngine } from "@apex/provider/engine";

import { FakeDocker } from "../../provider-container/tests/fake-docker.ts";
import { engineId } from "../src/left-behind.ts";
import { realProviders } from "../src/providers.ts";
import type { WorkerConfig } from "../src/settings.ts";
import { waitFor } from "./fakes.ts";

const app = { runner: path.join(import.meta.dirname, "../../provider-container/tests/fixtures/app/runner") };
const never = new AbortController().signal;
const config: WorkerConfig = { installId: "install", workerId: "w", revision: 1, settings: defaultWorkerSettings("server") };

test("an engine that isn't used any more: files are listed, packed and deleted; the rest goes", { timeout: 60_000 }, async (t) => {
  const docker = new FakeDocker({ app });
  t.after(() => docker.cleanup());
  await docker.up();
  const source = realProviders({
    backendUrl: "http://127.0.0.1:9",
    sandboxRoot: "/nowhere",
    runnerEntry: "/nowhere",
    apexImage: null,
    release: null,
    env: { PATH: `${docker.bin}:${process.env.PATH}`, HOME: process.env.HOME },
    log: () => {},
  });
  const leftOn = (free: (engine: ContainerEngine) => boolean = () => true) => source.leftOn!("docker", config, free);
  assert.equal(await leftOn(), null, "nothing was ever made there");
  assert.equal(await source.leftOn!("podman", config, () => true), null);

  const { engine } = docker;
  engine.registry.set("docker.io/library/one", {});
  const provider = await source.create(config, await source.detect("auto"), never);
  await provider.images!.prepare({ id: "img_1", kind: "registry", image: "one" }, { log() {} }, never);
  const sandbox = await provider.create(
    { runId: "r", attempt: 1, owner: "w", env: { APEX_FAKE_MODE: "exit", APEX_BACKEND_URL: "http://127.0.0.1:9", APEX_RUN_ID: "r" }, runToken: "t", timeoutMs: 60_000, session: { id: "s", kind: "chat" } },
    never
  );
  await sandbox.exited;
  await sandbox.destroy();
  await provider.close!();
  const volumes = () => [...engine.volumes.keys()].map((name) => name.split("-")[2]).sort();
  const images = () => [...engine.images.values()].flatMap(({ tags }) => [...tags]).filter((tag) => tag.includes("img_1"));
  assert.deepEqual(volumes(), ["files", "runtime"]);

  await docker.down();
  await assert.rejects(leftOn(), /doesn't answer/, "it may have something");
  await docker.up();
  assert.equal(await leftOn(() => false), null, "in use");
  assert.equal(images().length, 1);
  const left = (await leftOn())!;
  assert.equal(engineId(left.engine), "docker");
  assert.deepEqual(images(), []);
  const item = async () => (await left.list())[0];
  assert.deepEqual(await item(), { sessionId: "s", isolation: "container", state: "ready" });
  await left.apply([{ sessionId: "s", isolation: "vm", action: "delete" }]);
  assert.ok(await item(), "that was about another copy");
  await left.apply([{ sessionId: "s", isolation: "container", action: "compact" }]);
  assert.equal((await item())?.state, "compacted");
  await left.close();

  // Without ApexBuild's image there: still known, and deleted when it is time.
  const [apexImage] = [...engine.images.entries()].find(([, { env }]) => env.APEX_RUNNER_ENTRY)!;
  engine.images.delete(apexImage);
  const later = (await leftOn())!;
  assert.equal((await later.list()).length, 1);
  await later.apply([{ sessionId: "s", isolation: "container", action: "delete" }]);
  assert.deepEqual(await later.list(), []);
  await later.close();
  assert.equal(await leftOn(), null);
  await waitFor("no volume", () => !volumes().length);
});
