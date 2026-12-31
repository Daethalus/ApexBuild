// What the user sends while Codex works: the real Codex binary against a fake
// Responses API. Skipped where the binary isn't installed for this platform.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../../scripts/test-env.ts";

import type { AgentContext, AgentRequest, SteeredText } from "@apex/agent";

import { codexInstalled } from "../src/catalog.ts";
import { createAgent } from "../src/index.ts";
import { type Answer, fakeResponses, type RecordedRequest } from "./fake-responses.ts";

const options = {
  skip:
    process.platform === "win32"
      ? "POSIX shell commands"
      : codexInstalled()
        ? false
        : "The Codex binary isn't installed for this platform.",
  timeout: 60_000,
};

type Send = (id: string, text: string) => void;

/** What the user said in a request, without what Codex adds. */
const said = (request: RecordedRequest) =>
  request.input
    .filter((item) => item.role === "user")
    .flatMap((item) => (item.content as { text?: string }[]).map(({ text }) => text ?? ""))
    .filter((text) => !text.startsWith("<"));

/** One run whose model answers with `script`; `send` is the user writing to the agent. */
async function run(script: (said: string[], send: Send) => Answer, waiting: SteeredText[] = [], resume?: string) {
  let take: ((message: SteeredText) => void) | undefined;
  const fake = await fakeResponses({
    kind: "script",
    next: (request) => script(said(request), (id, text) => take?.({ id, text })),
  });
  // A developer's own ~/.codex must not add OpenAI models or a login.
  Object.assign(process.env, {
    OPENCODE_API_KEY: "go-test-key",
    APEX_CODEX_GO_BASE_URL: fake.baseUrl,
    APEX_CODEX_GO_MODELS_URL: fake.modelsUrl,
    CODEX_HOME: path.join(tmpdir(), "apex-codex-test-no-home"),
  });
  const dir = await mkdtemp(path.join(tmpdir(), "apex-codex-steering-"));
  const writes: string[] = [];
  const logs: string[] = [];
  const request: AgentRequest = {
    prompt: "go",
    history: [],
    instructions: "You are a test agent.",
    environment: "",
    model: { id: "kimi-k3", name: "Kimi K3" },
    tools: [],
    builtinSubagents: false,
    confinement: "sandbox",
    ...(resume && { resume: { transcript: resume, covered: 0 } }),
  };
  const context: AgentContext = {
    reply: {
      beginThinking() {},
      thinking() {},
      beginText() {},
      text: (delta) => void writes.push(delta),
      tool() {},
      toolResult: (_id, output) => void writes.push(`[${output.trim()}]`),
      userMessageRead: (id) => void writes.push(`[read ${id}]`),
    },
    progress() {},
    steering: {
      listen(listener) {
        take = listener;
        for (const message of waiting) listener(message);
        return () => (take = undefined);
      },
    },
    workdir: dir,
    transcript: path.join(dir, "transcript.jsonl"),
    signal: AbortSignal.timeout(50_000),
    log: (...args) => void logs.push(args.join(" ")),
  };
  try {
    const outcome = await createAgent().run(request, context);
    assert.equal(take, undefined, "the runtime stops taking messages when the run ends");
    return { outcome, writes, requests: fake.requests.map(said), logs };
  } finally {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a message sent during a command is read right after it", options, async () => {
  const result = await run((said, send) => {
    if (said.includes("Use the other port.")) return { text: "The other port it is." };
    setTimeout(() => send("msg-1", "Use the other port."), 500);
    return { name: "exec_command", arguments: { cmd: "sleep 2; echo built" } };
  });
  assert.deepEqual(result.outcome, { status: "completed" }, result.logs.join("\n"));
  assert.deepEqual(result.writes, ["[built]", "[read msg-1]", "The other port it is."]);
  assert.deepEqual(result.requests, [["go"], ["go", "Use the other port."]]);
});

test("a message sent while the model writes is answered in the same run", options, async () => {
  const result = await run((said, send) => {
    if (said.includes("One more thing.")) return { text: "ANSWERED" };
    setTimeout(() => send("msg-1", "One more thing."), 200);
    return { text: "REPLY", forMs: 700 };
  });
  assert.deepEqual(result.outcome, { status: "completed" }, result.logs.join("\n"));
  assert.deepEqual(result.writes, ["REPLY", "[read msg-1]", "ANSWERED"]);
});

test("messages that wait when the agent starts are all read, in order", options, async () => {
  const waiting = [
    { id: "msg-1", text: "First thing." },
    { id: "msg-2", text: "Second thing." },
  ];
  const result = await run(() => ({ text: "OK", forMs: 300 }), waiting);
  assert.deepEqual(result.outcome, { status: "completed" }, result.logs.join("\n"));
  assert.deepEqual(result.writes.filter((write) => write.startsWith("[read")), ["[read msg-1]", "[read msg-2]"]);
  assert.deepEqual(result.requests.at(-1), ["go", "First thing.", "Second thing."]);
});

test("messages sent as the reply ends start turns of the same run", options, async () => {
  let sent = 0;
  const result = await run((said, send) => {
    // Codex has nothing left to do when these come, or all but.
    if (sent < 3) for (const wait of [0, 20, 40]) setTimeout(() => send(`msg-${++sent}`, `Late ${sent}.`), wait);
    return { text: `after ${said.length}` };
  });
  assert.deepEqual(result.outcome, { status: "completed" }, result.logs.join("\n"));
  // Whichever were in time were read, in order, and answered; the runtime loses none it took.
  const read = result.writes.filter((write) => write.startsWith("[read"));
  assert.deepEqual(read, read.map((_, i) => `[read msg-${i + 1}]`));
  assert.equal(result.requests.at(-1)!.length, read.length + 1);
});

test("a message the model fails to answer stays unread", options, async () => {
  const result = await run((said, send) => {
    if (said.length > 1) return { status: 400 };
    setTimeout(() => send("msg-1", "One more thing."), 100);
    return { name: "exec_command", arguments: { cmd: "sleep 1; echo built" } };
  });
  assert.equal(result.outcome.status, "failed");
  assert.deepEqual(result.writes, ["[built]"]);
});
