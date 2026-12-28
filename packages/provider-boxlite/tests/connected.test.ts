// Sandboxes and containers of one worker on one engine: what they share, and
// what each does with what the other left (docs/runtimes.md §2, §3, §5).
import "../../../scripts/test-env.ts";

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";

import type { SandboxProvider } from "@apex/provider";
import { INSTALL_LABEL, INSTANCE_LABEL, ROLE_LABEL, WORKER_LABEL } from "@apex/provider/engine";
import { prefixOf } from "@apex/provider-container";

import { privateProxies } from "../src/proxies.ts";
import { FakeEngine, never, session, skip, spec, until, type World, world } from "./harness.ts";

function check(name: string, body: (world: World) => Promise<void>, options: Parameters<typeof world>[0] = {}) {
  test(name, { skip }, async () => {
    const current = await world(options);
    try {
      await body(current);
    } finally {
      await current.end();
    }
  });
}

/** For provider-container's stand-in for the runner, which has other names for its modes. */
const inContainer = (mode: string, more = {}) => spec(mode, { env: { APEX_FAKE_MODE: mode }, ...more });
const volumes = (engine: FakeEngine, part: string) => [...engine.volumes.keys()].filter((name) => name.includes(part));
const item = async (provider: SandboxProvider, id: string) => (await provider.sessionData!.list()).find(({ sessionId }) => sessionId === id);
const act = (provider: SandboxProvider, sessionId: string, action: "compact" | "delete") => provider.sessionData!.apply([{ sessionId, action }]);
const done = async (sandbox: Awaited<ReturnType<SandboxProvider["create"]>>) => {
  const info = await sandbox.exited;
  assert.equal(info.ok, true, info.reason);
  await sandbox.destroy();
};

test("a box reaches the server through the helper's relay and the worker's, and nothing else of it", { skip }, async () => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.url} ${request.headers.authorization} ${request.headers.host}`);
    response.end("hello");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const desktop of [false, true]) {
      const engine = new FakeEngine();
      engine.desktop = desktop;
      // The fake has no such host; the loopback is where it would lead.
      engine.before = (args) => {
        if (args[0] === "start") for (const relay of engine.withRole("relay")) relay.args = relay.args.map((arg) => (arg === "host.docker.internal" ? "127.0.0.1" : arg));
        return undefined;
      };
      const { provider, end } = await world({ engine, backendUrl: `http://${host}` });
      try {
        const sandbox = await (await provider()).create(spec("relay"), never());
        await done(sandbox);
        assert.match(sandbox.output!(), /\/api\/runner\/hello 200 hello/);
        assert.match(sandbox.output!(), /\/api\/workers 403/);
        assert.equal(engine.withRole("relay").length, desktop ? 1 : 0);
      } finally {
        await end();
      }
      assert.deepEqual(volumes(engine, "-relay-"), []);
    }
    assert.deepEqual(seen, Array(2).fill(`/api/runner/hello Bearer s3cret-run-token ${host}`));
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

check("a box gets a company's certificates and the image's variables, but not the server's", async ({ engine, provider, directory }) => {
  const file = path.join(directory, "company.pem");
  writeFileSync(file, "-----BEGIN CERTIFICATE-----");
  const made = await provider({}, { NODE_EXTRA_CA_CERTS: file, HTTPS_PROXY: "http://proxy.example:3128" });
  await done(await made.create(spec("exit"), never()));
  const sent = engine.boxlite.inputs.at(-1) as (typeof engine.boxlite.inputs)[0] & { extraCa?: string; certificates?: string };
  assert.equal(sent.extraCa, "-----BEGIN CERTIFICATE-----");
  assert.equal(sent.certificates, "/opt/apex/current/ca-certificates.crt");
  assert.ok(!JSON.stringify(engine.calls).includes("BEGIN CERTIFICATE"));
  assert.deepEqual(
    privateProxies({ HTTP_PROXY: "http://10.0.0.8:3128", HTTPS_PROXY: "http://proxy.example:3128" }),
    ["HTTP_PROXY"],
  );
  // What the volume says about itself is what the box is started with.
  const [config] = [...engine.helpers.values()].map((helper) => helper.config.runtime);
  const manifest = JSON.parse(readFileSync(path.join(engine.place(volumes(engine, "-runtime-")[0]), "current/manifest.json"), "utf8"));
  assert.equal(config.runner, `/opt/apex/current/${manifest.runner}`);
});

check("container → sandbox → container, with runs still going in both", async ({ engine, provider, containers }) => {
  const first = await containers();
  engine.registry.set("docker.io/library/one", { id: "sha256:one" });
  await first.images!.prepare({ id: "img_a", kind: "registry", image: "one" }, { log() {} }, never());
  const one = await first.create(inContainer("sleep", { imageId: "img_a", ...session("s1") }), never());

  const second = await provider();
  // As the worker does with every new provider.
  await second.images!.prune(new Set(["img_a"]));
  assert.ok(engine.findImage("sha256:one"), "its run still uses it");
  assert.equal(engine.withRole("run").length, 1);
  assert.equal((await item(second, "s1"))!.busy, true);
  await act(second, "s1", "delete");
  assert.equal(volumes(engine, "-files-s1").length, 1);
  const two = await second.create(spec("sleep", session("s2")), never());

  const third = await containers({ cpus: 2 });
  await third.images!.prune(new Set());
  assert.equal(engine.helperContainers.length, 1);
  assert.equal(engine.boxlite.live.size, 1);
  assert.equal(volumes(engine, "-sandbox-").length, 2, "the helper has them");
  assert.equal(await item(third, "s2"), undefined, "not its business yet");
  const three = await third.create(inContainer("sleep", session("s3")), never());

  await one.destroy();
  await first.close!();
  assert.equal(engine.withRole("run").length, 1);
  await two.destroy();
  await second.close!();
  assert.equal(engine.helperContainers.length, 0);
  assert.equal(engine.withRole("run").length, 1);
  // Nobody uses the sandboxes' things any more.
  await third.images!.prune(new Set());
  assert.equal(volumes(engine, "-sandbox-home").length, 0);
  assert.equal(engine.findImage("sha256:one"), undefined);
  await until("the sandbox's session", async () => (await item(third, "s2"))?.state === "ready");
  assert.equal(volumes(engine, "-runtime-").length, 1);
  await three.destroy();
  await done(await third.create(inContainer("exit"), never()));
});

for (const kind of ["containers", "provider"] as const) {
  check(`what a crashed worker of both kinds left, when ${kind === "containers" ? "containers" : "sandboxes"} start first`, async (current) => {
    const { engine, workerId } = current;
    const owner = { installId: "install", workerId };
    const prefix = prefixOf(owner);
    const labels = (role: string, more: Record<string, string> = {}) =>
      Object.entries({ [INSTALL_LABEL]: "install", [WORKER_LABEL]: workerId, [ROLE_LABEL]: role, ...more }).flatMap(([name, value]) => ["--label", `${name}=${value}`]);
    const volume = (name: string, role: string) => engine.run(["volume", "create", ...labels(role), name]);
    await volume(`${prefix}-relay-earlier-1`, "relay");
    await volume(`${prefix}-runtime-earlier`, "runtime");
    await volume(`${prefix}-sandbox-home`, "sandbox-home");
    await volume(`${prefix}-sandbox-files`, "sandbox-files");
    await volume(`${prefix}-files-s1`, "session");
    mkdirSync(path.join(engine.place("-sandbox-files"), "live/s2"), { recursive: true });
    const mounts: Record<string, string[]> = {
      run: [`${prefix}-relay-earlier-1:/run/apex:ro`, `${prefix}-runtime-earlier:/opt/apex:ro`, `${prefix}-files-s1:/workspace`],
      relay: [`${prefix}-relay-earlier-1:/run/apex`],
      "sandbox-helper": [`${prefix}-sandbox-home:/boxlite`, `${prefix}-sandbox-files:/boxlite/sessions`],
      helper: [],
    };
    for (const [role, list] of Object.entries(mounts)) {
      await engine.run(["create", "--name", `old-${role}`, ...labels(role, { [INSTANCE_LABEL]: "earlier" }), ...list.flatMap((mount) => ["--volume", mount]), "--entrypoint", "node", "apexbuild:test"]);
    }
    // Another installation's, and one that somebody made by hand.
    await engine.run(["create", "--name", "theirs", "--label", `${INSTALL_LABEL}=other`, "--label", `${WORKER_LABEL}=${workerId}`, "--label", `${ROLE_LABEL}=sandbox-helper`, "--entrypoint", "node", "apexbuild:test"]);
    await engine.run(["volume", "create", "theirs"]);
    engine.addImage(`localhost/${prefix}:img_old`);
    engine.addImage(`localhost/${prefix}:making-12345678`);

    const made = await current[kind]();
    await made.images!.prune(new Set());
    const names = [...engine.containers.keys()].filter((name) => name.startsWith("old-") || name === "theirs");
    assert.deepEqual(names, ["theirs"]);
    assert.ok(engine.volumes.has("theirs"));
    assert.deepEqual(volumes(engine, "earlier"), []);
    assert.deepEqual([...engine.images.values()].flatMap(({ tags }) => [...tags]), ["apexbuild:test"]);
    assert.equal(volumes(engine, "-sandbox-home").length, kind === "containers" ? 0 : 1);
    // The files of both kinds are there, and the server is told of them.
    for (const id of ["s1", "s2"]) await until(id, async () => (await item(made, id))?.state === "ready");
  });
}

check("the sandboxes' files while containers are in use: measured, packed, deleted, and the volume goes", async ({ engine, provider, containers }) => {
  const sandboxes = await provider();
  for (const id of ["s1", "s2"]) await done(await sandboxes.create(spec("work", session(id)), never()));
  await sandboxes.close!();
  const made = await containers();
  await done(await made.create(inContainer("exit", session("s1")), never()));
  await until("all three", async () => (await made.sessionData!.list()).length === 3);
  await until("a size", async () => (await item(made, "s2"))?.bytes);
  assert.ok(made.sessionData!.freeBytes!()! > 0);
  await act(made, "s2", "compact");
  assert.equal((await item(made, "s2"))!.state, "compacted");
  assert.ok(existsSync(path.join(engine.place("-sandbox-files"), "packed/s2.tar.zst")));
  // A session's copies of both kinds are two items, and an action is about the one it names.
  const kinds = async () => (await made.sessionData!.list()).flatMap(({ sessionId, isolation }) => (sessionId === "s1" ? [isolation] : [])).sort();
  assert.deepEqual(await kinds(), ["container", "vm"]);
  await made.sessionData!.apply([{ sessionId: "s1", isolation: "container", action: "delete" }]);
  assert.deepEqual(await kinds(), ["vm"]);
  assert.deepEqual(volumes(engine, "-files-s1"), []);
  await made.sessionData!.apply([{ sessionId: "s1", isolation: "vm", action: "delete" }]);
  assert.deepEqual(await kinds(), []);
  // Asked once: nobody else changes it.
  const looked = () => engine.calls.filter((call) => call.includes("/app/boxlite/session-files-command.js")).length;
  const before = looked();
  for (let i = 0; i < 3; i++) await made.sessionData!.list();
  assert.equal(looked(), before);
  // Never with the helper's privileges, nor with a network.
  const command = engine.calls.find((call) => call.includes("/app/boxlite/session-files-command.js"))!;
  assert.ok(!command.includes("--privileged") && command[command.indexOf("--network") + 1] === "none");

  // Back in a sandbox the session has its files, packed or not.
  const again = await provider();
  const sandbox = await again.create(spec("work", session("s2")), never());
  await done(sandbox);
  assert.match(sandbox.output!(), /run-\d+,run-\d+/);
  await again.close!();
  await until("the change", async () => (await item(made, "s2"))?.state === "ready");
  await act(made, "s2", "delete");
  assert.deepEqual(volumes(engine, "-sandbox-files"), []);
  assert.deepEqual(await made.sessionData!.list(), []);
});

check("sandboxes don't wait for the packing of their files, and the containers' are looked after too", async ({ engine, provider, containers }) => {
  const made = await containers();
  await done(await made.create(inContainer("exit", session("s1")), never()));
  await (await provider()).close!();
  mkdirSync(path.join(engine.place("-sandbox-files"), "live/s2"));
  await until("the sandbox's", async () => item(made, "s2"));
  engine.onStart = (container) => (container.args[0]?.includes("session-files-command") ? new Promise(() => {}) : engine.standIn(container));
  const packing = act(made, "s2", "compact");
  await until("it packs", () => engine.withRole("helper").some(({ args }) => args[0].includes("session-files-command")));
  const sandboxes = await provider();
  await packing;
  assert.ok(!engine.withRole("helper").some(({ args }) => args[0].includes("session-files-command")));
  assert.equal((await item(sandboxes, "s2"))!.state, "ready");
  await made.close!();

  await until("a size", async () => (await item(sandboxes, "s1"))?.bytes);
  await sandboxes.sessionData!.apply([{ sessionId: "s1", isolation: "vm", action: "delete" }]);
  assert.equal((await item(sandboxes, "s1"))!.isolation, "container", "that was about another copy");
  await act(sandboxes, "s1", "compact");
  assert.equal((await item(sandboxes, "s1"))!.state, "compacted");
  assert.equal(volumes(engine, "-archive-s1").length, 1);
  await act(sandboxes, "s1", "delete");
  assert.deepEqual(volumes(engine, "-s1"), []);
});

/** What a provider that was given up may leave: volumes that the next one uses or deletes. */
function nothingLeft(engine: FakeEngine) {
  assert.deepEqual([...engine.containers.keys()], []);
  assert.deepEqual(volumes(engine, "-relay-"), []);
  assert.deepEqual([...engine.images.values()].flatMap(({ tags }) => [...tags]).filter((tag) => tag.includes("making-")), []);
}

for (const [step, hang] of Object.entries({
  "ApexBuild's image is pulled": (engine: FakeEngine) => {
    engine.images.clear();
    engine.before = (args) => (args[0] === "pull" ? new Promise(() => {}) : undefined);
    return () => engine.count("pull") > 0;
  },
  "the runtime volume is filled": (engine: FakeEngine) => {
    engine.onStart = (container) => (container.args[0] === "--input-type=module" ? new Promise(() => {}) : engine.standIn(container));
    return () => engine.withRole("helper").some(({ status }) => status === "running");
  },
  "the relay is tried": (engine: FakeEngine) => {
    engine.onStart = (container) => (container.args[0]?.endsWith("probe.mjs") ? new Promise(() => {}) : engine.standIn(container));
    return () => engine.withRole("helper").some(({ args, status }) => args[0].endsWith("probe.mjs") && status === "running");
  },
  "the default image is checked": (engine: FakeEngine) => {
    engine.onStart = (container) => (container.entrypoint === "/bin/sh" ? new Promise(() => {}) : engine.standIn(container));
    return () => engine.withRole("helper").some(({ entrypoint, status }) => entrypoint === "/bin/sh" && status === "running");
  },
  "the helper doesn't answer": (engine: FakeEngine) => {
    engine.onStart = (container) => (container.entrypoint === "tini" ? new Promise(() => {}) : engine.standIn(container));
    return () => engine.count("exec") > 0;
  },
  "the image is exported": (engine: FakeEngine) => {
    const start = engine.start.bind(engine);
    // Nothing ever comes.
    engine.start = (args) => (args[0] === "save" ? (engine.calls.push([...args]), start(["wait-for-ever"])) : start(args));
    engine.before = (args) => (args[0] === "wait-for-ever" ? new Promise(() => {}) : undefined);
    return () => engine.count("save") > 0;
  },
  "the image is converted": (engine: FakeEngine) => {
    void until("the helper", () => engine.boxlite).then(() => (engine.boxlite.startDelayMs = 60_000));
    return () => engine.boxlite?.started.length > 0;
  },
})) {
  check(`given up while ${step}: quick, and nothing is left`, async ({ engine, provider, containers }) => {
    const kinds = /helper|exported|converted/.test(step) ? [provider] : [provider, containers];
    for (const make of kinds) {
      const waiting = hang(engine);
      const abort = new AbortController();
      const making = make({}, {}, abort.signal);
      making.catch(() => {});
      await until(step, waiting);
      const begun = Date.now();
      abort.abort();
      await assert.rejects(making);
      assert.ok(Date.now() - begun < 5_000, `${Date.now() - begun} ms`);
      nothingLeft(engine);
      // And the next one starts as if nothing had been.
      engine.before = undefined;
      engine.onStart = (container) => engine.standIn(container);
      Reflect.deleteProperty(engine, "start");
      if (engine.boxlite) engine.boxlite.startDelayMs = 0;
      if (!engine.findImage("apexbuild:test")) engine.addApexImage("apexbuild:test");
      const next = await make();
      await next.close!();
      assert.deepEqual(readdirSync(engine.place("-runtime-" + volumes(engine, "-runtime-")[0].split("-runtime-")[1])), ["current"]);
      for (const name of volumes(engine, "-")) await engine.run(["volume", "rm", name]);
      engine.calls.length = 0;
    }
  });
}

check("giving up a second provider leaves the first one's helper and runs", async ({ engine, provider }) => {
  const first = await provider();
  const running = await first.create(spec("sleep"), never());
  engine.registry.set("docker.io/library/debian", { id: "sha256:debian" });
  const abort = new AbortController();
  const start = engine.start.bind(engine);
  engine.start = (args) => (args[0] === "save" ? (abort.abort(), start(args)) : start(args));
  await assert.rejects(provider({ defaultImage: "debian" }, {}, abort.signal));
  Reflect.deleteProperty(engine, "start");
  assert.equal(engine.boxlite.live.size, 1);
  await running.destroy();
  await done(await first.create(spec("exit"), never()));
  assert.deepEqual([...engine.images.values()].flatMap(({ tags }) => [...tags]).filter((tag) => tag.includes("making-")), []);
});
