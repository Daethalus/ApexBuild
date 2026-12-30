import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { INSTALL_LABEL, WORKER_LABEL } from "@apex/provider/engine";

import { fullReference } from "../src/apex-image.ts";
import { prefixOf } from "../src/names.ts";
import { never, newEngine, OWNER, setup, spec, until } from "./helpers.ts";

const repository = `localhost/${prefixOf(OWNER)}`;
const says = (line: string) => (container: { entrypoint: string }) => (container.entrypoint === "/bin/sh" ? { code: 0, stdout: `apex-check ${line}\n` } : undefined);

function hooks() {
  const text: string[] = [];
  return { text, log: (piece: string) => void text.push(piece) };
}

test("full names", () => {
  assert.equal(fullReference("ubuntu:24.04"), "docker.io/library/ubuntu:24.04");
  assert.equal(fullReference("acme/agents"), "docker.io/acme/agents");
  assert.equal(fullReference("ghcr.io/acme/agents:3"), "ghcr.io/acme/agents:3");
  assert.equal(fullReference("localhost/x"), "localhost/x");
});

test("pull, check, use, replace and delete", async (t) => {
  const { engine, provider } = await setup(t);
  const images = provider.images!;
  engine.registry.set("docker.io/library/node:24", { size: 5000 });
  const log = hooks();
  assert.deepEqual(await images.prepare({ id: "img_a", kind: "registry", image: "node:24" }, log, never), { sizeBytes: 5000 });
  assert.match(log.text.join(""), /Pulled\./);
  assert.deepEqual(await images.list(), [{ id: "img_a", sizeBytes: 5000 }]);
  // The name it was pulled by goes, so nothing is left once ours is deleted.
  assert.equal(engine.findImage("docker.io/library/node:24"), undefined);

  const sandbox = await provider.create(spec("sleep", { imageId: "img_a" }), never);
  assert.equal(engine.withRole("run")[0]!.image, engine.findImage(`${repository}:img_a`)!.id);
  await images.prune(new Set());
  assert.equal((await images.list()).length, 1);
  await sandbox.destroy();
  await images.prune(new Set());
  assert.deepEqual(await images.list(), []);
  await assert.rejects(provider.create(spec("exit", { imageId: "img_a" }), never), /isn't on this worker/);
});

test("an image the machine had before keeps its own name", async (t) => {
  const { engine, provider } = await setup(t);
  engine.registry.set("ghcr.io/acme/x:1", { id: "sha256:same" });
  engine.addImage("ghcr.io/acme/x:1", { id: "sha256:same" });
  await provider.images!.prepare({ id: "img_a", kind: "registry", image: "ghcr.io/acme/x:1" }, hooks(), never);
  await provider.images!.prune(new Set());
  assert.ok(engine.findImage("ghcr.io/acme/x:1"));
});

test("a Dockerfile: BuildKit with Docker, the classic builder with Podman behind it, labels, no token", async (t) => {
  for (const [name, server, start] of [
    ["docker", "docker", ["buildx", "build", "--load"]],
    ["docker", "podman", ["build", "--label"]],
    ["podman", "podman", ["build", "--layers"]],
  ] as const) {
    const engine = newEngine(t, name);
    engine.server = server;
    const { provider } = await setup(t, { engine });
    await provider.images!.prepare({ id: "img_b", kind: "dockerfile", directory: "/checkout", dockerfile: "docker/Dockerfile", context: ".", commit: "abc" }, hooks(), never);
    const build = engine.calls.find((args) => args.includes("--file"))!;
    assert.deepEqual(build.slice(0, start.length), start);
    assert.deepEqual(build.slice(-3), ["--file", "/checkout/docker/Dockerfile", "/checkout"]);
    assert.deepEqual((await provider.images!.list())[0], { id: "img_b", commit: "abc", sizeBytes: 1000 });
    // Podman's cache of the steps is told apart from other people's, and pruned. Docker's can't be, and is left alone.
    await provider.images!.prune(new Set(["img_b"]));
    const prune = engine.calls.find((args) => args[1] === "prune");
    if (name === "podman") {
      const label = build[build.indexOf("--layer-label") + 1]!;
      assert.equal(label, `build.apex.layer=${prefixOf(OWNER)}`);
      assert.deepEqual(prune, ["image", "prune", "--force", "--filter", `label=${label}`, "--filter", "until=336h"]);
    } else assert.equal(prune, undefined);
    assert.ok(!engine.calls.some((args) => args[0] === "builder" || (args[0] === "buildx" && args[1] === "prune")));
  }
});

test("from scratch: the newest base image, no cached step, and Podman forgets the steps before", async (t) => {
  for (const [name, server, flags] of [
    ["docker", "docker", ["--pull", "--no-cache"]],
    ["docker", "podman", ["--pull", "--no-cache"]],
    ["podman", "podman", ["--pull=always", "--no-cache"]],
  ] as const) {
    const engine = newEngine(t, name);
    engine.server = server;
    const { provider } = await setup(t, { engine });
    const request = { id: "img_b", kind: "dockerfile" as const, directory: "/c", dockerfile: "Dockerfile", context: ".", commit: "1" };
    const pruned = () => engine.calls.filter((args) => args[1] === "prune");
    await provider.images!.prepare(request, hooks(), never);
    assert.ok(!engine.calls.some((args) => args.some((arg) => /^--(pull|no-cache)/.test(arg)) && args.includes("--file")));
    assert.deepEqual(pruned(), []);
    await provider.images!.prepare({ ...request, fresh: true }, hooks(), never);
    const build = engine.calls.findLast((args) => args.includes("--file"))!;
    assert.deepEqual(build.filter((arg) => /^--(pull|no-cache)/.test(arg)), flags);
    if (name === "podman") assert.match(pruned()[0]!.at(-1)!, /^until=\d+s$/);
    else assert.deepEqual(pruned(), []);
  }
});

test("the build's log says which repositories new clones start from, and which none can", async (t) => {
  const { engine, provider } = await setup(t);
  const inImage: Record<string, string[]> = {
    "/opt/apex-workspace/engine": [".git/index", "build/engine.o"],
    "/opt/apex-workspace/with space": [".git/index"],
    "/opt/apex-workspace/no-git": ["package.json"],
    "/workspace/lost": [".git/index"],
    "/workspace/output": ["file"],
  };
  // The files are there when check.sh, the real one, looks.
  engine.onStart = (container) => {
    if (container.entrypoint !== "/bin/sh") return undefined;
    for (const [folder, files] of Object.entries(inImage)) {
      for (const file of files) {
        const place = path.join(container.root, folder, file);
        mkdirSync(path.dirname(place), { recursive: true });
        writeFileSync(place, "");
      }
    }
    return undefined;
  };
  const request = { id: "img_b", kind: "dockerfile" as const, directory: "/c", dockerfile: "Dockerfile", context: ".", commit: "1" };
  const log = hooks();
  await provider.images!.prepare(request, log, never);
  assert.deepEqual(log.text.join("").split("Checking that agents can run in it.\n")[1]!.trim().split("\n"), [
    "New clones of engine start from /opt/apex-workspace/engine.",
    "Warning: /opt/apex-workspace/no-git has no .git, so no clone starts from it. If a .dockerignore leaves .git out, let it in.",
    "New clones of with space start from /opt/apex-workspace/with space.",
    "Warning: sessions don't see /workspace/lost, as their own files are there. Move it to /opt/apex-workspace/lost.",
    "The image is ready.",
  ]);
});

test("a rebuilt image replaces the old one; dangling results go, others' don't", async (t) => {
  const { engine, provider } = await setup(t);
  const request = { id: "img_b", kind: "dockerfile" as const, directory: "/c", dockerfile: "Dockerfile", context: ".", commit: "1" };
  await provider.images!.prepare(request, hooks(), never);
  const first = engine.findImage(`${repository}:img_b`)!.id;
  await provider.images!.prepare({ ...request, commit: "2" }, hooks(), never);
  const foreign = engine.addImage("x", { labels: { [INSTALL_LABEL]: OWNER.installId, [WORKER_LABEL]: "worker-2" } });
  foreign.tags.clear();
  engine.addImage(`localhost/other:img_z`);
  await provider.images!.prune(new Set(["img_b"]));
  assert.equal(engine.images.has(first), false);
  assert.ok(engine.images.has(foreign.id));
  assert.ok(engine.findImage("localhost/other:img_z"));
  assert.equal((await provider.images!.list())[0]!.commit, "2");
});

test("what is wrong with an image, and the good one stays", async (t) => {
  const { engine, provider } = await setup(t);
  const request = { id: "img_a", kind: "registry" as const, image: "acme/x" };
  engine.registry.set("docker.io/acme/x", {});
  await provider.images!.prepare(request, hooks(), never);
  const good = engine.findImage(`${repository}:img_a`)!.id;
  for (const [line, message] of [
    ["musl", /Alpine.*glibc/],
    ["node /lib/libc.so.6: version `GLIBC_2.28' not found", /too old/],
    ["node libstdc++.so.6: cannot open shared object file", /libstdc\+\+/],
    ["no-git", /has no git/],
    ["ok git version 2.25.1", /git 2\.25.*2\.31/],
  ] as const) {
    engine.onStart = says(line);
    await assert.rejects(provider.images!.prepare(request, hooks(), never), message);
    assert.equal(engine.findImage("docker.io/acme/x"), undefined);
  }
  engine.onStart = (container) => (container.entrypoint === "/bin/sh" ? { code: 127, stderr: 'exec: "/bin/sh": stat /bin/sh: no such file or directory\n' } : undefined);
  await assert.rejects(provider.images!.prepare(request, hooks(), never), /no shell/);
  engine.onStart = undefined;
  engine.registry.set("docker.io/acme/x", { arch: "arm64" });
  await assert.rejects(provider.images!.prepare(request, hooks(), never), /arm64.*amd64/);
  await assert.rejects(provider.images!.prepare({ ...request, image: "acme/none" }, hooks(), never), /Couldn't pull acme\/none/);
  await assert.rejects(provider.images!.prepare({ ...request, image: "--privileged" }, hooks(), never), /isn't an image name/);
  assert.deepEqual((await provider.images!.list()).map((image) => image.id), ["img_a"]);
  assert.equal(engine.findImage(`${repository}:img_a`)!.id, good);
});

test("stopped while pulling", async (t) => {
  const { engine, provider } = await setup(t);
  const abort = new AbortController();
  engine.before = (args) => (args[0] === "pull" ? new Promise(() => {}) : undefined);
  const preparing = provider.images!.prepare({ id: "img_a", kind: "registry", image: "acme/x" }, hooks(), abort.signal);
  await until("it pulls", () => engine.calls.some((args) => args[0] === "pull"));
  abort.abort();
  await assert.rejects(preparing);
  assert.deepEqual(await provider.images!.list(), []);
});

test("the default image: pulled again at the start, and the one here will do without a connection", async (t) => {
  const engine = newEngine(t);
  engine.registry.set("docker.io/library/ubuntu:24.04", { id: "sha256:new" });
  const { provider } = await setup(t, { engine, settings: { defaultImage: "ubuntu:24.04" } });
  const sandbox = await provider.create(spec("sleep"), never);
  assert.equal(engine.withRole("run")[0]!.image, "sha256:new");
  await sandbox.destroy();
  engine.registry.clear();
  await setup(t, { engine, settings: { defaultImage: "ubuntu:24.04" } });
  await assert.rejects(setup(t, { engine, settings: { defaultImage: "debian" } }), /Couldn't pull debian/);
});

test("ApexBuild's image: missing in a checkout, and something else by mistake", async (t) => {
  const engine = newEngine(t);
  engine.images.clear();
  await assert.rejects(setup(t, { engine }), /npm run image/);
  engine.addImage("nginx");
  await assert.rejects(setup(t, { engine, options: { apexImage: "nginx" } }), /isn't ApexBuild's image/);
  assert.equal(engine.containers.size, 0);
});
