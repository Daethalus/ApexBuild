// Saving and restoring a run's transcript: what is
// downloaded before the agent starts, and when the runtime's file is saved.
import assert from "node:assert/strict";
import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { after, test } from "node:test";

import { canContinueWith, restoreTranscript, transcriptDir, TranscriptSync } from "../src/transcript.ts";

const roots: string[] = [];
after(() => Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))));

async function tempDir() {
  const dir = await transcriptDir();
  roots.push(dir);
  return dir;
}

const resume = { runId: "run-1", runtime: "pi-coding-agent", covered: 2 };
const noLog = () => {};

test("the saved transcript is downloaded and unpacked", async () => {
  const dir = await tempDir();
  const file = await restoreTranscript({
    resume,
    dir,
    log: noLog,
    signal: new AbortController().signal,
    backend: {
      async downloadTranscript(destination) {
        const body = gzipSync('{"type":"session"}\n');
        await writeFile(destination, body);
        return body.length;
      },
    },
  });
  assert.ok(file);
  assert.equal(await readFile(file, "utf8"), '{"type":"session"}\n');
});

test("no resume, or a failed download, means a new session", async () => {
  const dir = await tempDir();
  const backend = {
    async downloadTranscript(): Promise<number> {
      throw new Error("HTTP 404");
    },
  };
  const signal = new AbortController().signal;
  assert.equal(await restoreTranscript({ resume: undefined, dir, backend, log: noLog, signal }), null);
  const logs: string[] = [];
  const result = await restoreTranscript({ resume, dir, backend, log: (...a) => logs.push(a.join(" ")), signal });
  assert.equal(result, null);
  assert.match(logs[0], /starting a new one: HTTP 404/);
});

/** A sync whose uploads are recorded (unpacked) instead of sent. */
async function recordingSync(worthSaving: () => boolean) {
  const dir = await tempDir();
  const uploads: { runtime: string; text: string }[] = [];
  const sync = new TranscriptSync({
    dir,
    log: noLog,
    worthSaving,
    intervalMs: 60 * 60_000,
    backend: {
      async uploadTranscript(file) {
        uploads.push({ runtime: file.runtime, text: gunzipSync(await readFile(file.path)).toString("utf8") });
        return { ok: true };
      },
    },
  });
  return { sync, uploads };
}

test("a save sends the file when it changed and the reply has started", async () => {
  let started = false;
  const { sync, uploads } = await recordingSync(() => started);
  await sync.begin("claude-agent-sdk");
  await writeFile(sync.file, '{"a":1}\n');
  await sync.save();
  assert.equal(uploads.length, 0, "nothing before the reply starts");

  started = true;
  await sync.save();
  await sync.save();
  assert.deepEqual(uploads, [{ runtime: "claude-agent-sdk", text: '{"a":1}\n' }], "an unchanged file isn't sent again");

  await appendFile(sync.file, '{"b":2}\n');
  await sync.finish();
  assert.equal(uploads.at(-1)?.text, '{"a":1}\n{"b":2}\n');
  await appendFile(sync.file, '{"c":3}\n');
  await sync.save();
  assert.equal(uploads.length, 2, "nothing after the last save");
});

test("a fallback attempt's transcript replaces the first one's", async () => {
  const { sync, uploads } = await recordingSync(() => true);
  await sync.begin("claude-agent-sdk");
  await writeFile(sync.file, '{"claude":1}\n');
  await sync.begin("pi-coding-agent");
  await sync.save();
  assert.equal(uploads.length, 0, "the old attempt's file is gone");
  await writeFile(sync.file, '{"pi":1}\n');
  await sync.finish();
  assert.deepEqual(uploads, [{ runtime: "pi-coding-agent", text: '{"pi":1}\n' }]);
});

test("the saved transcript masks secret values before it is uploaded", async () => {
  const dir = await tempDir();
  const uploads: string[] = [];
  const sync = new TranscriptSync({
    dir,
    log: noLog,
    worthSaving: () => true,
    intervalMs: 60 * 60_000,
    redact: (text) => text.split("sk-secret-value").join("***"),
    backend: {
      async uploadTranscript(file) {
        uploads.push(gunzipSync(await readFile(file.path)).toString("utf8"));
        return { ok: true };
      },
    },
  });
  await sync.begin("pi-coding-agent");
  await writeFile(sync.file, '{"line":"key sk-secret-value here"}\n{"ok":true}\n');
  await sync.finish();
  assert.deepEqual(uploads, ['{"line":"key *** here"}\n{"ok":true}\n']);
});

test("saves run one at a time, in order", async () => {
  const { sync, uploads } = await recordingSync(() => true);
  await sync.begin("pi-coding-agent");
  await writeFile(sync.file, '{"a":1}\n');
  const first = sync.save();
  await appendFile(sync.file, '{"b":2}\n');
  const second = sync.save();
  await Promise.all([first, second]);
  assert.equal(uploads.at(-1)?.text, '{"a":1}\n{"b":2}\n');
});

test("an OpenAI transcript only goes on with the secret it was written with", () => {
  const resume = { runId: "r", runtime: "codex-sdk", covered: 2, secretId: "a" };
  const secret = (id: string, name: "CODEX_AUTH_JSON" | "CLAUDE_CODE_OAUTH_TOKEN") => ({ id, name, label: id, value: id });
  assert.equal(canContinueWith(resume, secret("a", "CODEX_AUTH_JSON")), true);
  assert.equal(canContinueWith(resume, secret("b", "CODEX_AUTH_JSON")), false);
  assert.equal(canContinueWith({ ...resume, secretId: undefined }, secret("a", "CODEX_AUTH_JSON")), false);
  // An endpoint may pass on to OpenAI, whichever provider it is listed as.
  const endpoint = { baseUrl: "https://example.com/v1", api: "responses" as const };
  const at = (id: string) => ({ id, name: "COMMAND_CODE_API_KEY" as const, label: id, value: id, endpoint });
  assert.deepEqual([canContinueWith(resume, at("a")), canContinueWith(resume, at("b"))], [true, false]);
  // Without a choice it is the same sign-in as ever, and Claude's can be read by any account.
  assert.equal(canContinueWith(resume, undefined), true);
  assert.equal(canContinueWith(resume, secret("b", "CLAUDE_CODE_OAUTH_TOKEN")), true);
});
