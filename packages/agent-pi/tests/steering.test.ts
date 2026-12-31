// What the user sends while the agent works: the model's answers are scripted,
// the session, its queue and its tools are Pi's own.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { AgentContext, AgentRequest, SteeredText } from "@apex/agent";

import "./offline.ts";
import { createAgent } from "../src/index.ts";

type Answer = { text: string } | { bash: string } | { error: string };

let dir: string;
const saved = { ...process.env };
const originalStream = ModelRuntime.prototype.streamSimple;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "apex-pi-steering-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.OPENCODE_API_KEY = "sk-go";
});

afterEach(async () => {
  ModelRuntime.prototype.streamSimple = originalStream;
  process.env = { ...saved };
  await rm(dir, { recursive: true, force: true });
});

/** The user's messages in a request to the model. */
const said = (context: Context) =>
  context.messages.flatMap((m) =>
    m.role === "user"
      ? [typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join("")]
      : []
  );

/** One run whose model answers with `script`; `send` is the user writing to the agent. */
async function run(script: (request: string[], send: (id: string, text: string) => void) => Answer, waiting: SteeredText[] = []) {
  let take: ((message: SteeredText) => void) | undefined;
  let listening = false;
  const send = (id: string, text: string) => take?.({ id, text });
  const requests: string[][] = [];
  ModelRuntime.prototype.streamSimple = function (model, context) {
    requests.push(said(context));
    const answer = script(requests.at(-1)!, send);
    const stream = new AssistantMessageEventStream();
    const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 };
    const message: AssistantMessage = {
      role: "assistant",
      content:
        "text" in answer
          ? [{ type: "text", text: answer.text }]
          : "bash" in answer
            ? [{ type: "toolCall", id: `call_${requests.length}`, name: "bash", arguments: { command: answer.bash } }]
            : [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "text" in answer ? "stop" : "bash" in answer ? "toolUse" : "error",
      ...("error" in answer && { errorMessage: answer.error }),
      timestamp: Date.now(),
    };
    if (message.stopReason === "error") {
      stream.push({ type: "error", reason: "error", error: message });
    } else {
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason as "stop", message });
    }
    stream.end(message);
    return stream;
  } as typeof originalStream;

  const writes: string[] = [];
  const request: AgentRequest = {
    prompt: "go",
    history: [],
    instructions: "test",
    environment: "",
    model: { id: "glm-5.3", name: "GLM-5.3" },
    tools: [],
    builtinSubagents: false,
    confinement: "sandbox",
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
        listening = true;
        take = listener;
        for (const message of waiting) listener(message);
        return () => {
          listening = false;
          take = undefined;
        };
      },
    },
    workdir: dir,
    signal: AbortSignal.timeout(30_000),
    log() {},
  };
  const outcome = await createAgent().run(request, context);
  assert.equal(listening, false, "the runtime stops taking messages when the run ends");
  return { outcome, writes, requests };
}

test("a message sent during a command is read right after it", async () => {
  const result = await run((said, send) => {
    if (said.includes("Use the other port.")) return { text: "The other port it is." };
    setTimeout(() => send("msg-1", "Use the other port."), 100);
    return { bash: "sleep 0.5; echo built" };
  });
  assert.deepEqual(result.outcome, { status: "completed" });
  assert.deepEqual(result.writes, ["[built]", "[read msg-1]", "The other port it is."]);
});

test("a message sent while the model finishes its reply is answered in the same run", async () => {
  const result = await run((said, send) => {
    if (said.includes("/skill:x and more")) return { text: "ANSWERED" };
    send("msg-1", "/skill:x and more");
    return { text: "REPLY" };
  });
  assert.deepEqual(result.outcome, { status: "completed" });
  assert.deepEqual(result.writes, ["REPLY", "[read msg-1]", "ANSWERED"]);
});

test("messages that wait when the agent starts are in its first request, after the prompt", async () => {
  const waiting = [
    { id: "msg-1", text: "First thing." },
    { id: "msg-2", text: "Second thing." },
  ];
  const result = await run(() => ({ text: "OK" }), waiting);
  assert.deepEqual(result.writes, ["[read msg-1]", "[read msg-2]", "OK"]);
  assert.deepEqual(result.requests, [["go", "First thing.", "Second thing."]]);
});

test("a message the model fails to answer stays unread, and the reply before it stands", async () => {
  const result = await run((said, send) => {
    if (said.length > 1) return { error: "400 bad request" };
    send("msg-1", "One more thing.");
    return { text: "REPLY" };
  });
  assert.deepEqual(result.outcome, { status: "completed" });
  assert.deepEqual(result.writes, ["REPLY"]);

  const failed = await run(() => ({ error: "400 bad request" }), [{ id: "msg-1", text: "First thing." }]);
  assert.equal(failed.outcome.status, "failed");
  assert.deepEqual(failed.writes, []);
});
