import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  readTranscript,
  restoreSession,
  TranscriptWriter,
  TRANSCRIPT_TYPE,
} from "../src/transcript.ts";

const header = (sessionFile: string, cwd: string) =>
  JSON.stringify({
    type: TRANSCRIPT_TYPE,
    runtime: "codex-sdk",
    version: 1,
    threadId: "thread-1",
    sessionFile,
    cwd,
  });

test("reads a saved rollout and moves its paths to the new directory", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
  const file = path.join(dir, "transcript.jsonl");
  const cwd = process.platform === "win32" ? "C:\\old\\work" : "/old/work";
  const next = process.platform === "win32" ? "C:\\new\\work" : "/new/work";
  await writeFile(
    file,
    [
      header("sessions/2026/12/12/rollout-1.jsonl", cwd),
      JSON.stringify({ type: "session_meta", payload: { cwd } }),
      JSON.stringify({ type: "function_call", arguments: JSON.stringify({ cmd: `ls ${cwd}` }) }),
      // A torn last line is dropped.
      '{"type":"event"',
    ].join("\n")
  );
  try {
    const saved = await readTranscript(file, next);
    assert.equal(saved.threadId, "thread-1");
    assert.equal(saved.sessionFile, "sessions/2026/12/12/rollout-1.jsonl");
    assert.equal(saved.lines.length, 2);
    assert.match(saved.lines[0], new RegExp(next.replaceAll("\\", "\\\\")));
    assert.doesNotMatch(saved.lines[0], new RegExp(cwd.replaceAll("\\", "\\\\")));

    const home = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
    try {
      const restored = await restoreSession(saved, home);
      assert.match(restored.replaceAll("\\", "/"), /sessions\/2026\/12\/12\/rollout-1\.jsonl$/);
      const text = await readFile(restored, "utf8");
      assert.match(text, new RegExp(next.replaceAll("\\", "\\\\")));
    } finally {
      await rm(home, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("refuses another runtime's transcript and a rollout path outside sessions", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
  try {
    const claude = path.join(dir, "claude.jsonl");
    await writeFile(
      claude,
      [
        JSON.stringify({
          type: TRANSCRIPT_TYPE,
          runtime: "claude-agent-sdk",
          version: 1,
          sessionId: "s",
          cwd: "/work",
        }),
        JSON.stringify({ type: "user", text: "hi" }),
      ].join("\n")
    );
    await assert.rejects(readTranscript(claude, "/new"), /isn't a Codex transcript/);

    const escape = path.join(dir, "escape.jsonl");
    await writeFile(
      escape,
      [header("../outside.jsonl", "/work"), JSON.stringify({ type: "session_meta" })].join("\n")
    );
    await assert.rejects(readTranscript(escape, "/new"), /isn't under sessions/);

    const empty = path.join(dir, "empty.jsonl");
    await writeFile(empty, header("sessions/a.jsonl", "/work"));
    await assert.rejects(readTranscript(empty, "/new"), /no entries/);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("keeps the transcript in step with the live rollout", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
  try {
    const home = path.join(dir, "home");
    const rollout = path.join(home, "sessions", "2026", "12", "12", "rollout-1-thread-9.jsonl");
    await mkdir(path.dirname(rollout), { recursive: true });
    await writeFile(rollout, `${JSON.stringify({ type: "session_meta" })}\n`);
    const transcript = path.join(dir, "transcript.jsonl");
    const writer = new TranscriptWriter({ file: transcript, home, cwd: "/work", intervalMs: 60_000 });
    writer.start("thread-9");
    await writer.stop();

    const [first] = (await readFile(transcript, "utf8")).trim().split("\n");
    const parsed = JSON.parse(first) as Record<string, unknown>;
    assert.equal(parsed.threadId, "thread-9");
    assert.equal(parsed.sessionFile, "sessions/2026/12/12/rollout-1-thread-9.jsonl");
    assert.equal(parsed.cwd, "/work");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
