// Unit tests for the transcript helpers runtimes share.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { readJsonLines, rebasePaths } from "../src/transcript.ts";

test("a torn or empty line is dropped, whole objects are kept", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-transcript-"));
  const file = path.join(dir, "t.jsonl");
  await writeFile(file, '{"a":1}\n\n[1]\n{"b":"x"}\n{"c":"cut o');
  assert.deepEqual(await readJsonLines(file), ['{"a":1}', '{"b":"x"}']);
});

test("the old working directory becomes the new one, in paths and below", () => {
  const line = JSON.stringify({
    cwd: "/tmp/apex-run-ab12",
    input: { file_path: "/tmp/apex-run-ab12/repo/a.ts" },
    text: "cd /tmp/apex-run-ab12 && ls /tmp/apex-run-ab12x",
  });
  const out = JSON.parse(rebasePaths(line, "/tmp/apex-run-ab12", "/work/new dir"));
  assert.equal(out.cwd, "/work/new dir");
  assert.equal(out.input.file_path, "/work/new dir/repo/a.ts");
  // A longer name that only starts the same is another directory.
  assert.equal(out.text, "cd /work/new dir && ls /tmp/apex-run-ab12x");
});

test("Windows paths move as JSON writes them, and with forward slashes", () => {
  const from = "C:\\Temp\\apex-run-1";
  const to = "D:\\w\\run 2";
  const line = JSON.stringify({ a: `${from}\\x.txt`, b: "C:/Temp/apex-run-1/y", c: "$&" });
  const out = JSON.parse(rebasePaths(line, from, to));
  assert.equal(out.a, `${to}\\x.txt`);
  assert.equal(out.b, "D:/w/run 2/y");
  assert.equal(out.c, "$&");
});

test("the same directory leaves the line alone", () => {
  const line = '{"cwd":"/w"}';
  assert.equal(rebasePaths(line, "/w", "/w"), line);
});
