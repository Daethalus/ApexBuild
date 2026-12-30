import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { INSTALL_LABEL, INSTANCE_ID, INSTANCE_LABEL, WORKER_LABEL } from "@apex/provider/engine";

import { guestFile, RUNTIME_NODE } from "../src/helper.ts";
import { GUEST_FILES } from "../src/guest-files.ts";
import { guestSource } from "../scripts/embed-guest.ts";
import type { FakeEngine } from "./fake-engine.ts";
import { newEngine, never, OWNER, setup, spec, TOKEN, until } from "./helpers.ts";

const session = (id: string) => ({ session: { id, kind: "chat" as never } });

test("the embedded guest files are those in guest/", () => {
  assert.equal(readFileSync(path.join(import.meta.dirname, "../src/guest-files.ts"), "utf8"), guestSource());
  assert.ok(GUEST_FILES["launch.mjs"]);
});

test("a run: token and credentials on stdin only, own HOME, files in the session's volume, nothing left", async (t) => {
  const { engine, provider, logs } = await setup(t, {
    options: { env: { ANTHROPIC_API_KEY: "sk-secret", HOME: "/home/me", PATH: "/my/bin", APEX_WORKER_TOKEN: "worker-secret", HTTPS_PROXY: "http://proxy:1", SOMETHING: "else" } },
  });
  assert.equal(provider.name, "container");
  assert.equal(provider.isolation, "container");
  let raw: string[] = [];
  engine.onStart = (container) => void (container.labels["build.apex.role"] === "run" && (raw = container.raw));
  const sandbox = await provider.create(spec("exit", session("s1")), never);
  assert.deepEqual(await sandbox.exited, { ok: true, exitCode: 0 });
  await sandbox.destroy();
  await sandbox.destroy();

  const everything = JSON.stringify(engine.calls);
  for (const secret of [TOKEN, "sk-secret", "worker-secret"]) assert.ok(!everything.includes(secret), secret);
  assert.ok(!logs.join("\n").includes(TOKEN));
  assert.equal(raw[raw.indexOf("--user") + 1], "0:0");
  assert.ok(raw.includes("--init") && !raw.includes("--privileged"));
  assert.equal(raw[raw.indexOf("--cap-drop") + 1], "NET_RAW");
  // The run's image must never fill the volume that all runs start from.
  assert.ok(raw.some((arg) => arg.endsWith(":/opt/apex:ro,nocopy")));
  // An agent is root in there: with a writable relay directory it could take the place of the relay of all.
  assert.match(raw[raw.indexOf("--mount") + 1]!, /target=\/run\/apex,readonly$/);

  const files = [...engine.volumes].find(([name]) => name.endsWith("-files-s1"))![1];
  assert.equal(files.labels[INSTALL_LABEL], OWNER.installId);
  const seen = JSON.parse(readFileSync(path.join(files.dir, "seen.json"), "utf8"));
  assert.equal(seen.token, TOKEN);
  assert.equal(seen.env.ANTHROPIC_API_KEY, "sk-secret");
  assert.equal(seen.env.FROM_IMAGE, "yes");
  assert.match(seen.env.HOME, /\/root$/);
  assert.match(seen.env.NO_PROXY, /127\.0\.0\.1/);
  assert.match(seen.env.APEX_PREPARED_WORKSPACE, /\/opt\/apex-workspace$/);
  for (const name of ["APEX_WORKER_TOKEN", "SOMETHING", "APEX_DATA_DIR", "APEX_RUN_TOKEN"]) assert.equal(seen.env[name], undefined, name);
  assert.equal(engine.withRole("run").length, 0);
  assert.equal(engine.withRole("helper").length, 0);
});

test("a runner that fails: its code, its last line and its output", async (t) => {
  const { provider } = await setup(t);
  const sandbox = await provider.create(spec("fail"), never);
  const info = await sandbox.exited;
  assert.equal(info.ok, false);
  assert.equal(info.exitCode, 3);
  assert.equal(info.reason, "the fake runner failed");
  assert.match(info.output!, /run 1/);
  assert.ok(!info.output!.includes("APEX-READY"));
});

test("the memory limit is named", async (t) => {
  const { engine, provider } = await setup(t, { settings: { memoryMib: 512, cpus: 1.5 } });
  const sandbox = await provider.create(spec("sleep"), never);
  const container = engine.withRole("run")[0]!;
  assert.deepEqual([container.flags.get("--memory"), container.flags.get("--memory-swap"), container.flags.get("--cpus")], [["512m"], ["512m"], ["1.5"]]);
  container.oomKilled = true;
  process.kill(-container.child!.pid!, "SIGKILL");
  const info = await sandbox.exited;
  assert.match(info.reason!, /512 MiB of memory/);
});

test("the deadline: by the worker, and by the launcher when there is none", async (t) => {
  const { engine, provider } = await setup(t);
  const sandbox = await provider.create(spec("sleep", { timeoutMs: 300 }), never);
  assert.equal((await sandbox.exited).reason, "The sandbox exceeded its time limit.");
  await until("the container is gone", () => engine.withRole("run").length === 0);

  // No worker: only the launcher, started by hand in the same container.
  const files = await engine.run(["volume", "create", "by-hand"]).then(() => engine.volumes.get("by-hand")!);
  const runtime = [...engine.volumes.keys()].find((name) => name.includes("-runtime-"))!;
  await engine.run(["create", "--name", "alone", "--volume", `${runtime}:/opt/apex:ro`, "--volume", "by-hand:/workspace", "--entrypoint", RUNTIME_NODE, "apexbuild:dev", guestFile("launch.mjs")]);
  const input = JSON.stringify({ token: TOKEN, env: { APEX_FAKE_MODE: "sleep" }, timeoutMs: 100, relay: false });
  await assert.rejects(engine.run(["start", "--attach", "--interactive", "alone"], { input }), /exceeded its time limit/);
  assert.ok(existsSync(path.join(files.dir, "seen.json")));
});

test("aborted while the engine creates: no container and no session stay behind", async (t) => {
  const { engine, provider } = await setup(t);
  const abort = new AbortController();
  let release!: () => void;
  engine.before = async (args) => {
    if (args[0] !== "create" || !args.join(" ").includes("-run-")) return undefined;
    await new Promise<void>((resolve) => (release = resolve));
    return undefined;
  };
  const creating = provider.create(spec("sleep", session("s2")), abort.signal);
  await until("create was called", () => release !== undefined);
  abort.abort();
  setTimeout(() => release(), 50);
  await assert.rejects(creating, /aborted/);
  assert.equal(engine.withRole("run").length, 0);
  engine.before = undefined;
  await (await provider.create(spec("exit", session("s2")), never)).exited;
});

test("aborted after the start", async (t) => {
  const { engine, provider } = await setup(t, { internals: { startTimeoutMs: 20_000 } });
  const abort = new AbortController();
  engine.onStart = (container) => (container.labels["build.apex.role"] === "run" ? new Promise(() => {}) : undefined);
  const creating = provider.create(spec("sleep"), abort.signal);
  await until("it started", () => engine.withRole("run")[0]?.status === "running");
  abort.abort();
  await assert.rejects(creating, /aborted/);
  assert.equal(engine.withRole("run").length, 0);
});

test("a container that can't be removed keeps its session until it is gone", async (t) => {
  const { engine, provider } = await setup(t, { internals: { runWaitMs: 100 } });
  let broken = true;
  engine.before = (args) => (broken && args[0] === "rm" && args.at(-1)!.includes("-run-") ? { code: 1, stderr: "device busy\n" } : undefined);
  const sandbox = await provider.create(spec("exit", session("s3")), never);
  await sandbox.exited;
  await sandbox.destroy();
  assert.equal((await provider.sessionData!.list()).find((item) => item.sessionId === "s3")?.busy, true);
  await assert.rejects(provider.create(spec("exit", session("s3")), never), /still used/);
  broken = false;
  await until("removed later", () => engine.withRole("run").length === 0);
  await (await provider.create(spec("exit", session("s3")), never)).exited;
});

test("the engine's reason when a container doesn't start, and the next run repairs what is missing", async (t) => {
  const { engine, provider } = await setup(t);
  engine.onStart = (container) => (container.labels["build.apex.role"] === "run" ? { code: 127, stderr: "Error response from daemon: no such file: node\n" } : undefined);
  await assert.rejects(provider.create(spec("exit"), never), /didn't start: no such file: node/);
  engine.onStart = undefined;
  const runtime = [...engine.volumes.keys()].find((name) => name.includes("-runtime-"))!;
  await engine.run(["volume", "rm", runtime]);
  const sandbox = await provider.create(spec("exit"), never);
  assert.equal((await sandbox.exited).ok, true);
});

test("the client loses its connection: the run goes on", async (t) => {
  const { engine, provider } = await setup(t);
  const start = engine.start.bind(engine);
  let client: ReturnType<typeof start> | undefined;
  engine.start = (args) => (client = start(args));
  const sandbox = await provider.create(spec("sleep"), never);
  client!.kill();
  let settled = false;
  void sandbox.exited.then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(settled, false);
  process.kill(-engine.withRole("run")[0]!.child!.pid!, "SIGKILL");
  assert.equal((await sandbox.exited).exitCode, 137);
});

test("at the start: an earlier process's containers go, foreign ones and this process's stay", async (t) => {
  const engine = newEngine(t);
  const make = (name: string, labels: Record<string, string>) =>
    engine.run(["create", "--name", name, ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]), "--entrypoint", "node", "apexbuild:dev"]);
  const own = { [INSTALL_LABEL]: OWNER.installId, [WORKER_LABEL]: OWNER.workerId };
  await make("old", { ...own, [INSTANCE_LABEL]: "earlier" });
  await make("ours", { ...own, [INSTANCE_LABEL]: INSTANCE_ID });
  await make("unlabelled", own);
  await make("other-worker", { ...own, [WORKER_LABEL]: "worker-2", [INSTANCE_LABEL]: "earlier" });
  await make("other-install", { ...own, [INSTALL_LABEL]: "install-2", [INSTANCE_LABEL]: "earlier" });
  await make("the-users", {});
  engine.containers.get("unlabelled")!.created = "2020-01-01T00:00:00Z";
  // An engine that ignores filters must not matter.
  engine.before = (args) => (args[0] === "ps" ? { code: 0, stdout: [...engine.containers.values()].map((each) => `${each.id}\n`).join("") } : undefined);
  await setup(t, { engine });
  assert.deepEqual([...engine.containers.keys()].filter((name) => !name.startsWith("apex-")).sort(), ["other-install", "other-worker", "ours", "the-users"]);
});

test("the runtime volume: two at once, one interrupted, old ones deleted unless in use", async (t) => {
  const engine = newEngine(t);
  const [first, second] = await Promise.all([setup(t, { engine }), setup(t, { engine })]);
  const runtimes = () => [...engine.volumes.keys()].filter((name) => name.includes("-runtime-"));
  assert.equal(runtimes().length, 1);
  const { dir } = engine.volumes.get(runtimes()[0]!)!;
  assert.ok(existsSync(path.join(dir, "current/manifest.json")));
  // A new version while the first provider still has runs.
  engine.addApexImage("apexbuild:dev");
  await setup(t, { engine });
  assert.equal(runtimes().length, 2);
  await first.provider.close!();
  await second.provider.close!();
  await setup(t, { engine });
  assert.equal(runtimes().length, 1);

  // Interrupted: `current` isn't there, so the next one fills it.
  const other = newEngine(t);
  other.onStart = (container) => (container.entrypoint === "node" ? { code: 137, stderr: "killed\n" } : undefined);
  await assert.rejects(setup(t, { engine: other }), /Couldn't copy the runner/);
  other.onStart = undefined;
  const [half] = [...other.volumes.values()];
  mkdirSync(path.join(half!.dir, ".fill-7-1-x"));
  await setup(t, { engine: other });
  assert.deepEqual(readdirSync(half!.dir), ["current"]);
});

test("a run reaches the server's runner API, and nothing else of it", async (t) => {
  const server = http.createServer((request, response) => response.end(`${request.url} ${request.headers.authorization}`));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const name of ["direct", "helper", "pipes"] as const) {
    const engine = newEngine(t, name === "pipes" ? "podman" : "docker");
    engine.desktop = name !== "direct";
    // The fake has no such host; the loopback is where it would lead.
    engine.before = (args) => {
      if (args[0] !== "start") return undefined;
      for (const container of engine.withRole("relay")) container.args = container.args.map((arg) => (arg === "host.docker.internal" ? "127.0.0.1" : arg));
      return undefined;
    };
    const { provider } = await setup(t, { engine, options: { backendUrl } });
    assert.equal(engine.withRole("relay").length, name === "direct" ? 0 : 1);
    if (name === "pipes") {
      const { flags, args } = engine.withRole("relay")[0]!;
      assert.deepEqual([flags.get("--network"), args.length], [["none"], 1]);
      // The runs' tokens go through its output.
      assert.deepEqual(flags.get("--log-driver"), ["none"]);
    }
    const sandbox = await provider.create(spec("relay"), never);
    if (name !== "direct") {
      const { raw } = [...engine.calls].map((args) => ({ raw: args })).find(({ raw }) => raw[0] === "create" && raw.includes("build.apex.role=run"))!;
      assert.ok(raw.some((arg) => arg.endsWith(":/run/apex:ro,nocopy")));
    }
    assert.equal((await sandbox.exited).ok, true);
    assert.match(sandbox.output!(), new RegExp(`/api/runner/hello 200 /api/runner/hello Bearer ${TOKEN}`));
    assert.match(sandbox.output!(), /\/api\/workers 403/);
  }
});

test("the relay's helper: in the worker's own network, started again when it ends, gone after close", async (t) => {
  const engine = newEngine(t);
  await engine.run(["create", "--name", "me", "--entrypoint", "node", "apexbuild:dev"]);
  const me = engine.containers.get("me")!;
  me.status = "running";
  const self = { platform: "linux", hostname: "x", read: async (file: string) => (file.endsWith("mountinfo") ? `1 2 8:1 /var/lib/docker/containers/${me.id}/hostname /etc/hostname rw - ext4 x rw` : "") };
  const { provider } = await setup(t, { engine, internals: { self } });
  const relay = engine.withRole("relay")[0]!;
  assert.deepEqual(relay.flags.get("--network"), [`container:${me.id}`]);
  process.kill(-relay.child!.pid!, "SIGKILL");
  await until("another helper", () => engine.withRole("relay").some((each) => each.name !== relay.name && each.status === "running"));
  await provider.close!();
  assert.equal(engine.withRole("relay").length, 0);
  assert.ok(![...engine.volumes.keys()].some((name) => name.includes("-relay-")));
});

test("where the machine's name leads nowhere, over the helper's pipes; started again when it ends", async (t) => {
  const engine = newEngine(t);
  engine.desktop = true;
  let probes = 0;
  engine.onStart = (container) => (container.args[0]?.endsWith("probe.mjs") && ++probes === 1 ? { code: 1, stderr: "no answer\n" } : undefined);
  const server = http.createServer((_request, response) => response.end("answered"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { provider, logs } = await setup(t, { engine, options: { backendUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } });
  assert.equal(probes, 2);
  assert.ok(logs.some((line) => line.includes("a helper's input and output")), logs.join("\n"));
  const [relay, ...others] = engine.withRole("relay");
  assert.equal(others.length, 0);
  process.kill(-relay!.child!.pid!, "SIGKILL");
  await until("another helper", () => engine.withRole("relay").some((each) => each.name !== relay!.name && each.status === "running"));
  const sandbox = await provider.create(spec("relay"), never);
  assert.equal((await sandbox.exited).ok, true);
  assert.match(sandbox.output!(), /hello 200 answered/);
  await provider.close!();
  assert.equal(engine.withRole("relay").length, 0);
});

test("nothing gets through: a problem that says so", async (t) => {
  const engine = newEngine(t);
  engine.onStart = (container) => (container.args[0]?.endsWith("probe.mjs") ? { code: 1, stderr: "connect EACCES\n" } : undefined);
  await assert.rejects(setup(t, { engine }), /Containers can't reach this worker .*shared socket.*loopback/s);
  assert.equal(engine.containers.size, 0);
});

test("GPU: Docker's option, Podman's device, and a problem instead of going on without", async (t) => {
  for (const [name, server, option, value] of [
    ["docker", "docker", "--gpus", "all"],
    ["podman", "podman", "--device", "nvidia.com/gpu=all"],
    ["docker", "podman", "--device", "nvidia.com/gpu=all"],
  ] as const) {
    const engine = newEngine(t, name);
    engine.server = server;
    engine.onStart = (container) => (container.entrypoint === "nvidia-smi" ? { code: 0, stdout: "RTX\n" } : undefined);
    const { provider } = await setup(t, { engine, settings: { gpu: true } });
    const sandbox = await provider.create(spec("sleep"), never);
    assert.deepEqual(engine.withRole("run")[0]!.flags.get(option), [value]);
    await sandbox.destroy();
  }
  const engine = newEngine(t);
  engine.onStart = (container) => (container.entrypoint === "nvidia-smi" ? { code: 125, stderr: 'could not select device driver "" with capabilities: [[gpu]]\n' } : undefined);
  await assert.rejects(setup(t, { engine, settings: { gpu: true } }), /NVIDIA Container Toolkit/);
});

/** In a container that has the GPUs: prints `lines`, then does `last`. */
function fakeNvidiaSmi(engine: FakeEngine, lines: string, last = "exec sleep 60") {
  const file = path.join(engine.dir, "bin/nvidia-smi");
  writeFileSync(file, `#!/bin/sh\ncase "$*" in *--loop=1*) ;; *) echo RTX; exit ;; esac\nprintf '${lines}'\n${last}\n`);
  chmodSync(file, 0o755);
  engine.programs.set("nvidia-smi", file);
}

test("how busy the GPUs are: from a container that has them, once somebody asks, and it ends with the provider", async (t) => {
  const engine = newEngine(t);
  fakeNvidiaSmi(engine, "0, 40\\n1, 0\\n0, 50\\n1, 1\\n");
  const { provider, logs } = await setup(t, { engine, settings: { gpu: true } });
  assert.equal(engine.withRole("gpu").length, 0);
  await until("the GPUs' use", () => provider.gpuPercents!() !== undefined);
  assert.deepEqual(provider.gpuPercents!(), [45, 1]);
  const [container, ...others] = engine.withRole("gpu");
  assert.deepEqual(others, [], "one goes on, instead of a new one each time");
  for (const [flag, value] of [["--gpus", "all"], ["--network", "none"], ["--log-driver", "none"]] as const) {
    assert.deepEqual(container!.flags.get(flag), [value]);
  }
  await provider.close!();
  assert.equal(engine.withRole("gpu").length, 0);
  assert.deepEqual(logs.filter((line) => /GPU/.test(line)), []);
});

test("the GPUs' container ends when the worker is gone, and says what is wrong when nvidia-smi fails", async (t) => {
  const engine = newEngine(t);
  fakeNvidiaSmi(engine, "0, 40\\n");
  const { provider } = await setup(t, { engine, settings: { gpu: true } });
  await until("the GPU's use", () => provider.gpuPercents!() !== undefined);
  // What the engine does when its client died with the worker.
  const container = engine.withRole("gpu")[0]!;
  container.child!.stdin!.end();
  await container.ended;
  await until("no number", () => provider.gpuPercents!() === undefined);

  const broken = newEngine(t);
  fakeNvidiaSmi(broken, "0, 40\\nFailed to initialize NVML: Driver/library version mismatch\\n", "exit 18");
  const second = await setup(t, { engine: broken, settings: { gpu: true } });
  second.provider.gpuPercents!();
  await until("the reason", () => second.logs.some((line) => /how busy the GPU is: The NVIDIA driver was updated/.test(line)));
  assert.equal(second.provider.gpuPercents!(), undefined);
});

test("without the GPU nobody looks at it", async (t) => {
  const { provider } = await setup(t);
  assert.equal(provider.gpuPercents, undefined);
});
