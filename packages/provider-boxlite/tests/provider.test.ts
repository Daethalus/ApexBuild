import "../../../scripts/test-env.ts";

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { INSTANCE_ID, INSTANCE_LABEL } from "@apex/provider/engine";

import { type imageTar, never, session, skip, spec, until, type World, world } from "./harness.ts";

function check(name: string, body: (world: World) => Promise<void>) {
  test(name, { skip }, async () => {
    const current = await world();
    try {
      await body(current);
    } finally {
      await current.end();
    }
  });
}

/** Every file below a directory, read as text. */
function contents(directory: string): string {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "latin1"))
    .join("\n");
}

check("the helper is privileged, labelled and has no port, and leaves with its volumes kept", async ({ engine, provider, workerId }) => {
  const made = await provider();
  assert.equal(made.name, "boxlite");
  assert.equal(made.isolation, "vm");
  const [helper] = engine.helperContainers;
  assert.ok(helper.raw.includes("--privileged") && helper.raw.includes("/dev/kvm"));
  assert.ok(!helper.raw.some((arg) => arg === "--publish" || arg === "-p" || arg.includes("docker.sock")));
  assert.equal(helper.labels["build.apex.install"], "install");
  assert.equal(helper.labels["build.apex.worker"], workerId);
  assert.equal(helper.labels[INSTANCE_LABEL], INSTANCE_ID);
  // Nobody else is privileged, and what the helper only reads it can't write.
  assert.equal(engine.calls.filter((call) => call.includes("--privileged")).length, 1);
  assert.deepEqual(helper.mounts.map(({ target, options }) => [target, options]), [["/boxlite", ""], ["/boxlite/sessions", ""], ["/run/apex-repositories", "ro,nocopy"], ["/opt/apex", "ro,nocopy"], ["/run/apex", ""]]);
  assert.ok(helper.flags.get("--mount")![0].endsWith(",readonly"));
  assert.deepEqual([...engine.helpers.values()][0].config.deny, ["203.0.113.7", "172.17.0.1"]);
  await made.close!();
  assert.equal(engine.containers.size, 0);
  assert.deepEqual([...engine.volumes.values()].map(({ labels }) => labels["build.apex.role"]).sort(), ["repository", "runtime", "sandbox-files", "sandbox-home"]);
  await provider();
  assert.equal(engine.volumes.size, 4);
});

check("what a box gets", async ({ engine, provider }) => {
  const made = await provider({ cpus: 0.5, memoryMib: 777 }, { ANTHROPIC_API_KEY: "sk-model", PATH: "/worker/bin", HTTPS_PROXY: "http://proxy", SECRET: "x" });
  const sandbox = await made.create(spec("exit", session("s1")), never());
  assert.deepEqual(await sandbox.exited, { ok: true, exitCode: 0, signal: null });
  const box = engine.boxlite.started.at(-1)!;
  assert.equal(box.cpus, 0.5);
  assert.equal(box.memoryMib, 777);
  assert.deepEqual(box.allowNet, ["1.1.1.0/24"]);
  assert.deepEqual(
    box.mounts.map(({ guest, readOnly }) => [guest, readOnly]),
    // A VM on x86 has no interrupt lines for a third (host/shared.ts).
    [["/opt/apex", true], ["/workspace", false]],
  );
  assert.equal(engine.boxlite.started[0].mounts.length, 2, "what tries an image out gets as many");
  const { env, cwd } = engine.boxlite.inputs.at(-1)!;
  assert.equal(cwd, "/workspace");
  assert.equal(env.APEX_BACKEND_URL, "http://192.168.127.254:7080");
  assert.equal(env.HOME, "/root");
  assert.ok(!env.TMPDIR.startsWith("/workspace"));
  assert.equal(env.ANTHROPIC_API_KEY, "sk-model");
  assert.equal(env.HTTPS_PROXY, "http://proxy");
  assert.match(env.NO_PROXY, /192\.168\.127\.254/);
  assert.equal(env.PATH, undefined);
  assert.equal(env.SECRET, undefined);
  assert.equal(env.APEX_REPOSITORY_COPIES, "/opt/apex/repositories");
  assert.equal(env.APEX_PREPARED_WORKSPACE, "/opt/apex-workspace");
  // A model check has no session: nothing of it is kept.
  await (await made.create(spec("exit"), never())).exited;
  assert.ok(!engine.boxlite.started.at(-1)!.mounts.some((mount) => mount.guest === "/workspace"));
});

check("the token and the credentials are in no argument, file or log", async ({ engine, provider, lines, directory }) => {
  const made = await provider({}, { ANTHROPIC_API_KEY: "sk-model-secret" });
  for (const mode of ["exit", "fail"]) await (await made.create(spec(mode, session("s1")), never())).exited;
  assert.equal(engine.boxlite.inputs.at(-1)!.token, "s3cret-run-token");
  await made.sessionData!.apply([{ sessionId: "s1", action: "compact" }]);
  const everything = [JSON.stringify(engine.calls), engine.boxlite.seen.join(), engine.logs.join(), lines.join(), contents(directory)].join("\n");
  assert.doesNotMatch(everything, /s3cret-run-token|sk-model-secret/);
});

check("output reaches the log and the exit, whole and in order", async ({ provider, lines }) => {
  const made = await provider();
  const sandbox = await made.create(spec("flood"), never());
  assert.equal((await sandbox.exited).ok, true);
  assert.equal(sandbox.output!().length, 8192);
  assert.ok(!lines.some((line) => line.includes("\ufffd")));
  assert.ok(lines.some((line) => / 0 ─+$/.test(line)) && lines.some((line) => / 1999 ─+$/.test(line)));
});

check("how a run ended", async ({ engine, provider }) => {
  const made = await provider();
  const failed = await (await made.create(spec("fail"), never())).exited;
  assert.deepEqual(failed, { ok: false, reason: "fake runner failed", exitCode: 3, signal: null, output: "fake runner failed\n" });
  const killed = await (await made.create(spec("killed"), never())).exited;
  assert.deepEqual([killed.reason, killed.signal], ["The runner was killed (SIGKILL).", "SIGKILL"]);
  const late = await (await made.create(spec("sleep", { timeoutMs: 100 }), never())).exited;
  assert.equal(late.reason, "The sandbox exceeded its time limit.");
  // What only a guest's kernel can do, as the launcher tells it.
  const oom = '{"exit":{"code":null,"signal":"SIGKILL","oom":true}}\n';
  engine.boxlite.fail = { launcher: ['{"started":true}\n', "garbage\n", oom.slice(0, 20), oom.slice(20)] };
  assert.match((await (await made.create(spec("exit"), never())).exited).reason!, /4096 MiB of memory/);
  engine.boxlite.fail = { launcher: ['{"error":"The runner couldn\'t be started: ENOENT"}\n'] };
  await assert.rejects(made.create(spec("exit"), never()), /ENOENT/);
  engine.boxlite.fail = {};
  const lost = await made.create(spec("sleep"), never());
  for (const { kill } of [...engine.boxlite.live.values()]) kill();
  assert.match((await lost.exited).reason!, /VM stopped unexpectedly/);
  await until("the boxes to go", () => engine.boxlite.live.size === 0);
});

check("a run that is stopped", async ({ engine, provider }) => {
  const made = await provider();
  const sandbox = await made.create(spec("sleep", session("s1")), never());
  assert.equal((await made.sessionData!.list())[0].busy, true);
  await Promise.all([sandbox.destroy(), sandbox.destroy()]);
  assert.equal((await sandbox.exited).reason, "The sandbox was stopped.");
  assert.equal(engine.boxlite.live.size, 0);
  assert.equal((await made.sessionData!.list())[0].busy, undefined);
  await sandbox.destroy();
});

check("an abort while the VM boots waits for it to be gone", async ({ engine, provider }) => {
  const made = await provider();
  engine.boxlite.startDelayMs = 400;
  const abort = new AbortController();
  const creating = made.create(spec("sleep", session("s1")), abort.signal);
  setTimeout(() => abort.abort(), 200);
  await assert.rejects(creating, /aborted/);
  assert.equal(engine.boxlite.live.size, 0);
  // Its files are free again.
  engine.boxlite.startDelayMs = 0;
  await (await made.create(spec("exit", session("s1")), never())).exited;
});

check("a box that can't boot rejects with BoxLite's reason; one that doesn't stop is tried again", async ({ engine, provider }) => {
  const made = await provider();
  engine.boxlite.fail = { start: "no user namespaces" };
  await assert.rejects(made.create(spec("exit"), never()), /no user namespaces/);
  engine.boxlite.fail = { destroy: 1 };
  assert.equal((await (await made.create(spec("exit"), never())).exited).ok, true);
  assert.ok(engine.logs.some((line) => /Couldn't end the box/.test(line)));
});

check("a helper that dies takes its runs with it and is started again", async ({ engine, provider, lines }) => {
  const made = await provider();
  const sandbox = await made.create(spec("sleep", session("s1")), never());
  engine.crash();
  const { ok, reason } = await sandbox.exited;
  assert.equal(ok, false);
  assert.match(reason!, /^The sandbox was lost/);
  await sandbox.destroy();
  await until("a new helper", () => engine.helpers.size === 1);
  assert.equal(engine.helperContainers.length, 1, "the old one is removed");
  // With the images and the files it had.
  const again = await made.create(spec("work", session("s1")), never());
  assert.equal((await again.exited).ok, true);
  assert.equal(engine.count("save"), 1);
  assert.ok(lines.some((line) => /Starting it again/.test(line)));
});

check("a worker that goes silent loses its boxes", async ({ engine, provider }) => {
  const made = await provider();
  const box = await made.create(spec("sleep"), never());
  // The box runs, however long that took. From the next sign of life on, the one
  // after it comes too late.
  engine.graceMs = 1_000;
  assert.equal((await box.exited).ok, false);
  await until("the helper to say why", () => engine.logs.some((line) => /worker is gone/.test(line)));
});

check("messages for a person when sandboxes can't work", async ({ engine, provider }) => {
  engine.refuse = 'Error response from daemon: error gathering device information while adding custom device "/dev/kvm": no such file or directory.';
  await assert.rejects(provider(), /This machine has no \/dev\/kvm/);
  engine.refuse = null;
  engine.problem = "BoxLite can't run here: no KVM";
  await assert.rejects(provider(), /no KVM/);
  assert.equal(engine.containers.size, 0);
});

check("a rootless engine isn't asked for more files than its user may open", async ({ engine, provider }) => {
  engine.rootless = true;
  await provider();
  assert.ok(!engine.helperContainers[0].raw.includes("--ulimit"));
});

check("two providers share the helper, and the last one out removes it", async ({ engine, provider }) => {
  const first = await provider();
  const running = await first.create(spec("sleep"), never());
  const second = await provider({ cpus: 1, memoryMib: 1000 });
  assert.equal(engine.containers.size, 1);
  await second.images!.prune(new Set());
  await (await second.create(spec("exit"), never())).exited;
  await running.destroy();
  await first.close!();
  assert.equal(engine.containers.size, 1);
  await (await second.create(spec("exit"), never())).exited;
  await second.close!();
  assert.equal(engine.containers.size, 0);
  // And one after that starts anew.
  await provider();
  assert.equal(engine.containers.size, 1);
});

check("an image is brought over once, then named, reused and pruned", async ({ engine, provider }) => {
  const made = await provider();
  assert.equal(engine.count("save"), 1);
  engine.offer("docker.io/library/ubuntu", "sha256:ubuntu", { zstd: true, text: "ubuntu" });
  const A = "img_aaaaaaaaaaaaaaaaaaaa";
  const B = "img_bbbbbbbbbbbbbbbbbbbb";
  const said: string[] = [];
  const hooks = { log: (text: string) => void said.push(text) };
  const { sizeBytes } = await made.images!.prepare({ id: A, kind: "registry", image: "ubuntu" }, hooks, never());
  assert.ok(sizeBytes! > 0);
  assert.match(said.join(""), /Converting/);
  assert.equal(engine.count("save"), 2);

  // The same image under another id, now from a Dockerfile: nothing is copied.
  engine.built = { id: "sha256:ubuntu" };
  const build = { id: B, kind: "dockerfile" as const, directory: "/x", dockerfile: "Dockerfile", context: ".", commit: "abc" };
  await made.images!.prepare(build, hooks, never());
  assert.equal(engine.count("save"), 2);
  assert.deepEqual(await made.images!.list(), [
    { id: A, sizeBytes },
    { id: B, sizeBytes, commit: "abc" },
  ]);

  // The engine keeps none of it.
  assert.equal(engine.findImage("sha256:ubuntu"), undefined);

  // Its layers went once BoxLite had a disk of it.
  const layouts = path.join(engine.home, "images/layouts");
  for (const name of readdirSync(layouts)) assert.equal(readdirSync(path.join(layouts, name, "blobs/sha256")).filter((blob) => readFileSync(path.join(layouts, name, "blobs/sha256", blob), "utf8") === "ubuntu").length, 0);

  const disks = path.join(engine.home, "boxlite/images/disk-images");
  const running = await made.create(spec("sleep", { imageId: B }), never());
  await made.images!.prune(new Set());
  assert.deepEqual(await made.images!.list(), []);
  assert.equal(readdirSync(disks).length, 2, "a box still uses it");
  await assert.rejects(made.create(spec("exit", { imageId: B }), never()), /image isn't in the sandbox helper/);
  await running.destroy();
  await made.images!.prune(new Set());
  assert.equal(readdirSync(disks).length, 1, "the default image stays");
  await (await made.create(spec("exit"), never())).exited;
});

check("images that can't be used say why, and leave nothing", async ({ engine, provider }) => {
  const made = await provider();
  const id = "img_cccccccccccccccccccc";
  const attempt = async (options: Parameters<typeof imageTar>[1]) => {
    engine.offer("docker.io/library/bad", `sha256:bad-${Math.random()}`, options);
    await made.images!.prepare({ id, kind: "registry", image: "bad" }, { log() {} }, never());
  };
  await assert.rejects(attempt({ arch: "s390x" }), /The image has no version|is for linux\/s390x/);
  engine.boxlite.fail = { node: 127 };
  await assert.rejects(attempt({ text: "alpine" }), /glibc/);
  engine.boxlite.fail = {};
  assert.deepEqual(await made.images!.list(), []);
  assert.equal(readdirSync(path.join(engine.home, "images/layouts")).length, 1);
  assert.ok(!existsSync(path.join(engine.home, "images/incoming")));
  // The format of Podman behind Docker's client.
  await attempt({ legacy: true, text: "from podman" });
  assert.equal((await made.images!.list()).length, 1);
  const abort = new AbortController();
  const aborting = made.images!.prepare({ id, kind: "registry", image: "bad" }, { log() {} }, AbortSignal.abort());
  abort.abort();
  await assert.rejects(aborting);
});
