// Guarded-mode file tools: every tool stays inside
// the working directory, `find` included.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { confinedGlob, guardedToolDefinitions } from "../src/guard.ts";

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "apex-pi-guard-"));
  const work = path.join(base, "work");
  const outside = path.join(base, "outside");
  await mkdir(path.join(work, "src"), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(work, "src", "app.ts"), "export const x = 1;\n");
  await writeFile(path.join(outside, "secret.env"), "TOKEN=1\n");
  const tools = new Map(guardedToolDefinitions(work).map((tool) => [tool.name, tool]));
  return { work, outside, tools };
}

/** Run a tool the way Pi does; Pi reports a thrown error as a failed call. */
async function run(
  tools: Map<string, { execute: (...args: any[]) => Promise<unknown> }>,
  name: string,
  params: Record<string, unknown>
) {
  const tool = tools.get(name);
  assert.ok(tool, name);
  return tool.execute(`call-${name}`, params, new AbortController().signal, () => {}, undefined);
}

function text(result: unknown): string {
  const content = (result as { content: { type: string; text?: string }[] }).content;
  return content.map((part) => part.text ?? "").join("\n");
}

test("find lists files inside the working directory", async () => {
  const { tools } = await setup();
  const result = await run(tools, "find", { pattern: "*.ts" });
  assert.match(text(result), /src\/app\.ts/);
});

test("find refuses a search path outside the working directory", async () => {
  const { tools, outside } = await setup();
  await assert.rejects(run(tools, "find", { pattern: "*", path: outside }));
  await assert.rejects(run(tools, "find", { pattern: "*", path: ".." }));
  await assert.rejects(run(tools, "find", { pattern: "*", path: "~" }));
});

test("find refuses patterns that leave the search path", async () => {
  const { tools, outside } = await setup();
  await assert.rejects(run(tools, "find", { pattern: "../outside/*" }));
  await assert.rejects(
    run(tools, "find", { pattern: `${outside.replaceAll("\\", "/")}/*` })
  );
});

test("find doesn't list through a link out of the working directory", async () => {
  const { work, outside } = await setup();
  try {
    await symlink(outside, path.join(work, "link"), "junction");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return;
    throw err;
  }
  const found = await confinedGlob(work, "*.env", work, { limit: 100 });
  assert.deepEqual(found, []);
});

test("read, grep and ls refuse paths outside the working directory", async () => {
  const { tools, outside } = await setup();
  await assert.rejects(run(tools, "read", { path: path.join(outside, "secret.env") }));
  await assert.rejects(run(tools, "grep", { pattern: "TOKEN", path: outside }));
  await assert.rejects(run(tools, "ls", { path: outside }));
});

test("write refuses a path outside the working directory", async () => {
  const { tools, outside } = await setup();
  await assert.rejects(
    run(tools, "write", { path: path.join(outside, "planted.txt"), content: "x" })
  );
});
