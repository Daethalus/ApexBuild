// APEX_CLAUDE_PATH: a packaged app keeps Claude Code outside its archive.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { cliOptions, createAgent } from "../src/index.ts";

test("without APEX_CLAUDE_PATH the SDK finds its own binary", () => {
  assert.equal(cliOptions().pathToClaudeCodeExecutable, undefined);
});

test("every query starts the binary at APEX_CLAUDE_PATH", {
  skip: process.platform === "win32" && "a shell script stands in for the binary",
  timeout: 30_000,
}, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-claude-path-"));
  t.after(async () => {
    delete process.env.APEX_CLAUDE_PATH;
    await rm(dir, { recursive: true, force: true });
  });
  const started = path.join(dir, "started");
  const fake = path.join(dir, "claude");
  await writeFile(fake, `#!/bin/sh\necho started >> "${started}"\nexit 3\n`);
  await chmod(fake, 0o755);
  process.env.APEX_CLAUDE_PATH = fake;
  const count = async () => (await readFile(started, "utf8").catch(() => "")).split("\n").length - 1;

  const agent = createAgent();
  await assert.rejects(agent.listModels!());
  assert.equal(await count(), 1);
  const signal = new AbortController().signal;
  await assert.rejects(
    agent.complete!(
      { prompt: "hi", instructions: "Title it.", maxTokens: 50, model: { id: "claude-test", name: "Test" } },
      { signal, log: () => {} } as unknown as Parameters<NonNullable<typeof agent.complete>>[1]
    )
  );
  assert.equal(await count(), 2);
});
