import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import type { SandboxProvider } from "@apex/provider";

import type { FakeEngine } from "./fake-engine.ts";
import { never, newEngine, setup, spec, until } from "./helpers.ts";

const session = (id: string) => ({ session: { id, kind: "chat" as never } });
const volume = (engine: FakeEngine, what: "files" | "archive", id: string) => [...engine.volumes].find(([name]) => name.endsWith(`-${what}-${id}`));
const dir = (engine: FakeEngine, what: "files" | "archive", id: string) => volume(engine, what, id)?.[1].dir;
const isPack = (container: { args: string[] }) => container.args[1] === "pack";
const isUnpack = (container: { args: string[] }) => container.args[1] === "unpack";

async function run(provider: SandboxProvider, id: string): Promise<string> {
  const sandbox = await provider.create(spec("exit", session(id)), never);
  const info = await sandbox.exited;
  assert.equal(info.ok, true, info.reason);
  await sandbox.destroy();
  return sandbox.output!();
}

async function withFiles(t: TestContext) {
  const engine = newEngine(t);
  const all = await setup(t, { engine });
  assert.match(await run(all.provider, "s"), /run 1/);
  return all;
}
const compact = (provider: SandboxProvider, id = "s") => provider.sessionData!.apply([{ sessionId: id, action: "compact" }]);
const state = async (provider: SandboxProvider, id = "s") => (await provider.sessionData!.list()).find((item) => item.sessionId === id);

test("files stay between runs, are packed, and come back as they were", async (t) => {
  const { engine, provider } = await withFiles(t);
  const files = dir(engine, "files", "s")!;
  writeFileSync(path.join(files, "script"), "x".repeat(100_000));
  chmodSync(path.join(files, "script"), 0o4751);
  linkSync(path.join(files, "script"), path.join(files, "same"));
  symlinkSync("/etc/passwd", path.join(files, "link"));
  mkdirSync(path.join(files, "sub dir/ünicode"), { recursive: true });
  writeFileSync(path.join(files, "sub dir/ünicode/-rf"), "hello");
  chmodSync(path.join(files, "sub dir"), 0o700);
  assert.equal((await state(provider))?.state, "ready");

  await compact(provider);
  assert.equal(dir(engine, "files", "s"), undefined);
  assert.deepEqual(readdirSync(dir(engine, "archive", "s")!), ["files.tar.zst"]);
  const packed = await state(provider);
  assert.equal(packed?.state, "compacted");
  assert.ok(packed!.bytes! > 100 && packed!.bytes! < 50_000);

  assert.match(await run(provider, "s"), /run 2/);
  assert.equal(dir(engine, "archive", "s"), undefined);
  const back = dir(engine, "files", "s")!;
  assert.equal(statSync(path.join(back, "script")).mode & 0o7777, 0o4751);
  assert.equal(statSync(path.join(back, "script")).ino, statSync(path.join(back, "same")).ino);
  assert.equal(readlinkSync(path.join(back, "link")), "/etc/passwd");
  assert.equal(lstatSync(path.join(back, "sub dir")).mode & 0o777, 0o700);
  assert.equal(readFileSync(path.join(back, "sub dir/ünicode/-rf"), "utf8"), "hello");
});

test("cut off while packing: the files count, whatever is in the archive's volume", async (t) => {
  const { engine, provider } = await withFiles(t);
  // As a crash leaves it: a volume with a piece of an archive.
  engine.onStart = (container) => {
    if (!isPack(container)) return undefined;
    writeFileSync(path.join(engine.volumes.get(container.mounts.at(-1)!.source)!.dir, "part"), "half");
    // And nobody there to clean up.
    engine.before = (args) => (args[0] === "volume" && args[1] === "rm" ? { code: 1, stderr: "the engine is gone\n" } : undefined);
    return { code: 137, stderr: "killed\n" };
  };
  await compact(provider);
  engine.onStart = engine.before = undefined;
  assert.ok(dir(engine, "files", "s") && dir(engine, "archive", "s"));
  assert.equal((await state(provider))?.state, "ready");
  assert.match(await run(provider, "s"), /run 2/);
  assert.equal(dir(engine, "archive", "s"), undefined);
});

test("cut off after packing, before the files are deleted: nothing is lost", async (t) => {
  const { engine, provider } = await withFiles(t);
  engine.before = (args) => (args[1] === "rm" && args[2]!.includes("-files-") ? { code: 1, stderr: "the engine is gone\n" } : undefined);
  await compact(provider);
  engine.before = undefined;
  assert.ok(existsSync(path.join(dir(engine, "archive", "s")!, "files.tar.zst")));
  assert.ok(dir(engine, "files", "s"));
  // Packing again finishes the job.
  await compact(provider);
  assert.equal(dir(engine, "files", "s"), undefined);
  assert.match(await run(provider, "s"), /run 2/);
});

test("cut off while unpacking: the archive counts, not the half of the files", async (t) => {
  const { engine, provider } = await withFiles(t);
  await compact(provider);
  engine.onStart = (container) => {
    if (!isUnpack(container)) return undefined;
    writeFileSync(path.join(engine.volumes.get(container.mounts.at(-1)!.source)!.dir, "count"), "99");
    return { code: 137, stderr: "killed\n" };
  };
  await assert.rejects(provider.create(spec("exit", session("s")), never), /Couldn't unpack/);
  engine.onStart = undefined;
  assert.ok(dir(engine, "files", "s") && dir(engine, "archive", "s"));
  assert.match(await run(provider, "s"), /run 2/);
});

test("a run doesn't start while the old archive can't be deleted", async (t) => {
  const { engine, provider } = await withFiles(t);
  await compact(provider);
  engine.before = (args) => (args[1] === "rm" && args[2]!.includes("-archive-") ? { code: 1, stderr: "busy\n" } : undefined);
  await assert.rejects(provider.create(spec("exit", session("s")), never), /busy/);
  engine.before = undefined;
  assert.match(await run(provider, "s"), /run 2/);
});

test("a damaged archive: the session starts without its files instead of never", async (t) => {
  const { engine, provider, logs } = await withFiles(t);
  await compact(provider);
  truncateSync(path.join(dir(engine, "archive", "s")!, "files.tar.zst"), 60);
  assert.match(await run(provider, "s"), /run 1/);
  assert.ok(logs.some((line) => /damaged/.test(line)));
});

test("an archive is read to its end, also when tar needs no more of it", async (t) => {
  const { engine, provider, logs } = await withFiles(t);
  await compact(provider);
  const archive = () => path.join(dir(engine, "archive", "s")!, "files.tar.zst");
  const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };
  // tar has ended long before these zeros have.
  const long = zstdCompressSync(Buffer.concat([zstdDecompressSync(readFileSync(archive())), Buffer.alloc(64 << 20)]), checksum);
  writeFileSync(archive(), long);
  assert.match(await run(provider, "s"), /run 2/);
  await compact(provider);
  long[long.length - 1]! ^= 1;
  writeFileSync(archive(), long);
  assert.match(await run(provider, "s"), /run 1/);
  assert.ok(logs.some((line) => /damaged/.test(line)));
});

test("a run stops packing and gets the files; what a run holds isn't touched", async (t) => {
  const { engine, provider } = await withFiles(t);
  engine.onStart = (container) => (isPack(container) ? new Promise(() => {}) : undefined);
  const packing = compact(provider);
  await until("it packs", () => engine.withRole("helper").some((each) => isPack(each) && each.status === "running"));
  assert.equal((await state(provider))?.busy, true);
  const sandbox = await provider.create(spec("sleep", session("s")), never);
  await packing;
  engine.onStart = undefined;
  assert.equal(engine.withRole("helper").filter(isPack).length, 0);
  await provider.sessionData!.apply([{ sessionId: "s", action: "delete" }, { sessionId: "s", action: "compact" }]);
  assert.ok(dir(engine, "files", "s"));
  await sandbox.destroy();
  await provider.sessionData!.apply([{ sessionId: "s", action: "delete" }]);
  assert.equal(await state(provider), undefined);
});

test("another provider of the same process knows what a run holds", async (t) => {
  const { engine, provider } = await withFiles(t);
  const other = await setup(t, { engine });
  const sandbox = await provider.create(spec("sleep", session("s")), never);
  await other.provider.sessionData!.apply([{ sessionId: "s", action: "delete" }]);
  assert.ok(dir(engine, "files", "s"));
  await sandbox.destroy();
});

test("deleting takes the files first: half unpacked ones never look whole", async (t) => {
  const { engine, provider } = await withFiles(t);
  await compact(provider);
  engine.volumes.set(volume(engine, "archive", "s")![0].replace("-archive-", "-files-"), { labels: volume(engine, "archive", "s")![1].labels, dir: engine.dir });
  engine.before = (args) => (args[1] === "rm" && args[2]!.includes("-files-") ? { code: 1, stderr: "busy\n" } : undefined);
  await provider.sessionData!.apply([{ sessionId: "s", action: "delete" }]);
  assert.ok(dir(engine, "archive", "s"));
  engine.before = undefined;
  engine.volumes.delete(volume(engine, "files", "s")![0]);
});

test("sizes come later, and measuring makes way for a deletion", async (t) => {
  const { engine, provider } = await withFiles(t);
  writeFileSync(path.join(dir(engine, "files", "s")!, "big"), Buffer.alloc(300_000, 1));
  await until("it is measured", async () => ((await state(provider))?.bytes ?? 0) > 300_000);
  assert.ok(provider.sessionData!.freeBytes!()! > 0);
  engine.onStart = (container) => (container.args[1] === "measure" ? new Promise(() => {}) : undefined);
  await run(provider, "s2");
  await until("it measures", () => engine.withRole("helper").some((each) => each.args[1] === "measure" && each.status === "running"));
  await provider.sessionData!.apply([{ sessionId: "s2", action: "delete" }]);
  assert.equal(await state(provider, "s2"), undefined);
  // Never made anew by the helper's mount.
  assert.equal(dir(engine, "files", "s2"), undefined);
});

test("a volume with that name and other labels is never touched", async (t) => {
  const { engine, provider } = await withFiles(t);
  const name = volume(engine, "files", "s")![0].replace(/-s$/, "-theirs");
  engine.volumes.set(name, { labels: {}, dir: engine.dir });
  await provider.sessionData!.apply([{ sessionId: "theirs", action: "delete" }, { sessionId: "../x", action: "delete" }]);
  assert.ok(engine.volumes.has(name));
  await assert.rejects(provider.create(spec("exit", session("theirs")), never), /isn't this worker's/);
  assert.equal(await state(provider, "theirs"), undefined);
  engine.volumes.delete(name);
});

test("list never rejects", async (t) => {
  const { engine, provider } = await withFiles(t);
  const before = await provider.sessionData!.list();
  engine.before = (args) => (args[0] === "volume" ? { code: 1, stderr: "down\n" } : undefined);
  assert.equal((await provider.sessionData!.list()).length, before.length);
  await compact(provider);
  engine.before = undefined;
});
