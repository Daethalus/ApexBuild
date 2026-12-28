import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { SessionFiles } from "../host/session-files.ts";
import { never, skip, until } from "./harness.ts";

type Fixture = { root: string; outside: string; logs: string[]; open(): Promise<SessionFiles> };

function check(name: string, body: (fixture: Fixture) => Promise<void>) {
  test(name, { skip }, async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "apex-sessions-"));
    const outside = path.join(directory, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret"), "untouched");
    const logs: string[] = [];
    const root = path.join(directory, "sessions");
    try {
      await body({ root, outside, logs, open: () => SessionFiles.open(root, (...args) => void logs.push(args.join(" "))) });
      assert.equal(readFileSync(path.join(outside, "secret"), "utf8"), "untouched");
      assert.deepEqual(readdirSync(outside), ["secret"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

const take = (files: SessionFiles, id: string) => files.acquire(id, never(), () => {});
const compact = (files: SessionFiles, sessionId: string) => files.apply([{ sessionId, action: "compact" }], never());
const states = (files: SessionFiles) => Object.fromEntries(files.list().map(({ sessionId, state }) => [sessionId, state]));

/** A working directory as a hostile agent could leave it. */
function hostile(directory: string, outside: string) {
  writeFileSync(path.join(directory, "file"), "content ".repeat(10_000));
  writeFileSync(path.join(directory, "--checkpoint-action=exec=touch pwned"), "");
  writeFileSync(path.join(directory, "a\nb"), "newline");
  symlinkSync(outside, path.join(directory, "way-out"));
  symlinkSync(path.join(outside, "secret"), path.join(directory, "link"));
  symlinkSync(".", path.join(directory, "loop"));
  mkdirSync(path.join(directory, "locked"));
  writeFileSync(path.join(directory, "locked/inner"), "inner");
  writeFileSync(path.join(directory, "run.sh"), "#!/bin/sh\n");
  chmodSync(path.join(directory, "run.sh"), 0o755);
}

check("compacting and unpacking give back the same tree and follow no link", async ({ open, root, outside }) => {
  const files = await open();
  const first = await take(files, "s1");
  hostile(first.directory, outside);
  first.release();
  await until("its size", () => (files.list()[0].bytes ?? 0) > 70_000);

  await compact(files, "s1");
  assert.deepEqual(states(files), { s1: "compacted" });
  assert.ok(files.list()[0].bytes! < 10_000);
  assert.ok(!existsSync(path.join(root, "live/s1")));
  assert.deepEqual(readdirSync(path.join(root, "tmp")), []);

  const again = await take(files, "s1");
  assert.deepEqual(readdirSync(again.directory).sort(), ["--checkpoint-action=exec=touch pwned", "a\nb", "file", "link", "locked", "loop", "run.sh", "way-out"]);
  assert.equal(readlinkSync(path.join(again.directory, "way-out")), outside);
  assert.equal(readFileSync(path.join(again.directory, "file"), "utf8").length, 80_000);
  assert.equal(lstatSync(path.join(again.directory, "run.sh")).mode & 0o777, 0o755);
  assert.ok(!existsSync(path.join(root, "packed/s1.tar.zst")));
  again.release();
  await files.apply([{ sessionId: "s1", action: "delete" }], never());
  assert.deepEqual(files.list(), []);
  assert.deepEqual(readdirSync(path.join(root, "live")), []);
});

check("one run at a time, and nothing is done while it has them", async ({ open }) => {
  const files = await open();
  const held = await take(files, "s1");
  await assert.rejects(take(files, "s1"), /Another run/);
  await files.apply([{ sessionId: "s1", action: "delete" }, { sessionId: "s1", action: "compact" }, { sessionId: "nobody", action: "delete" }], never());
  assert.ok(existsSync(held.directory));
  held.release();
  held.release();
  (await take(files, "s1")).release();
});

check("a run doesn't wait for the packing of its files", async ({ open }) => {
  const files = await open();
  const first = await take(files, "s1");
  writeFileSync(path.join(first.directory, "file"), Buffer.alloc(200_000_000, "some content "));
  first.release();
  const packing = compact(files, "s1");
  assert.equal(files.list()[0].busy, true);
  const second = await take(files, "s1");
  await packing;
  assert.equal(lstatSync(path.join(second.directory, "file")).size, 200_000_000);
  assert.deepEqual(states(files), { s1: "ready" });
});

check("after a crash there is one good copy", async ({ open, root }) => {
  const files = await open();
  for (const id of ["both", "packed"]) {
    const { directory, release } = await take(files, id);
    writeFileSync(path.join(directory, "file"), id);
    release();
  }
  await compact(files, "packed");
  // Ended between writing the archive and moving the directory away, or the other way round.
  writeFileSync(path.join(root, "packed/both.tar.zst"), "an old archive");
  // And in the middle of an archive.
  writeFileSync(path.join(root, "tmp/7"), "half an archive");
  const next = await open();
  assert.deepEqual(states(next), { packed: "compacted", both: "ready" });
  assert.deepEqual(readdirSync(path.join(root, "tmp")), []);
  assert.deepEqual(readdirSync(path.join(root, "packed")), ["packed.tar.zst"]);
  for (const id of ["both", "packed"]) assert.equal(readFileSync(path.join((await take(next, id)).directory, "file"), "utf8"), id);
});

check("an archive is read to its end, also when tar needs no more of it", async ({ open, root, logs }) => {
  const files = await open();
  const first = await take(files, "s1");
  writeFileSync(path.join(first.directory, "file"), "content");
  first.release();
  await compact(files, "s1");
  const archive = path.join(root, "packed/s1.tar.zst");
  const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };
  // tar has ended long before these zeros have.
  const long = zstdCompressSync(Buffer.concat([zstdDecompressSync(readFileSync(archive)), Buffer.alloc(64 << 20)]), checksum);
  writeFileSync(archive, long);
  const again = await take(files, "s1");
  assert.equal(readFileSync(path.join(again.directory, "file"), "utf8"), "content");
  again.release();
  await compact(files, "s1");
  long[long.length - 1] ^= 1;
  writeFileSync(archive, long);
  const last = await take(files, "s1");
  assert.deepEqual(readdirSync(last.directory), []);
  last.release();
  assert.match(logs.join(), /damaged/);
});

check("a damaged archive costs the session its files, not its next run", async ({ open, root, logs }) => {
  const files = await open();
  (await take(files, "s1")).release();
  await compact(files, "s1");
  const archive = path.join(root, "packed/s1.tar.zst");
  const data = readFileSync(archive);
  data[data.length - 6] ^= 0xff;
  writeFileSync(archive, data);
  const { directory } = await take(files, "s1");
  assert.deepEqual(readdirSync(directory), []);
  assert.deepEqual(states(files), { s1: "ready" });
  assert.deepEqual(readdirSync(path.join(root, "tmp")), []);
  assert.ok(!existsSync(archive));
  assert.match(logs.join(), /damaged/);
});

check("an id can't be a path", async ({ open }) => {
  const files = await open();
  for (const id of ["", ".", "..", "../outside", "a/b", ".hidden", "a\0", "x".repeat(200)]) await assert.rejects(take(files, id), /isn't a session's id/);
});
