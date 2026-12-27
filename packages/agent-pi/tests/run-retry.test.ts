// A whole run through `createAgent().run()` against a provider that answers
// 429 "RateLimit.Exceeded", the error that ended GLM-5.3 runs on OpenCode Go
// when several sessions shared the key. The model requests are scripted; the
// session, its retries and the run's outcome are the real ones.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { AgentContext, AgentRequest } from "@apex/agent";

import "./offline.ts";
import { createAgent } from "../src/index.ts";
import { MAX_RETRIES } from "../src/retry.ts";

const RATE_LIMITED =
  '429 {"type":"error","error":{"type":"RateLimit.Exceeded","message":"Rate limit exceeded. Please try again later."}}';

type Scripted =
  | { error: string }
  | { text: string }
  | { toolCall: string };

let dir: string;
const saved = { ...process.env };
const originalStream = ModelRuntime.prototype.streamSimple;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "apex-pi-run-retry-"));
  // No host Pi login; the OpenCode key selects OpenCode Go, as in production.
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.OPENCODE_API_KEY = "sk-go";
});

afterEach(async () => {
  ModelRuntime.prototype.streamSimple = originalStream;
  process.env = { ...saved };
  await rm(dir, { recursive: true, force: true });
});

/** Answers the run's model requests in order, one scripted response each. */
function scriptModel(responses: Scripted[]) {
  let requests = 0;
  ModelRuntime.prototype.streamSimple = function (model) {
    const next = responses[Math.min(requests++, responses.length - 1)];
    const stream = new AssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content:
        "text" in next
          ? [{ type: "text", text: next.text }]
          : "toolCall" in next
            ? [{ type: "toolCall", id: `call_${requests}`, name: next.toolCall, arguments: {} }]
            : [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error" in next ? "error" : "toolCall" in next ? "toolUse" : "stop",
      ...("error" in next ? { errorMessage: next.error } : {}),
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: message });
    if (message.stopReason === "error") {
      stream.push({ type: "error", reason: "error", error: message });
    } else {
      stream.push({ type: "done", reason: message.stopReason as "stop", message });
    }
    stream.end(message);
    return stream;
  } as typeof originalStream;
  return () => requests;
}

/** Runs one turn on GLM-5.3, recording the reply, the agent panel and the log. */
async function run(retryDelay: (attempt: number) => number) {
  const request: AgentRequest = {
    prompt: "hello",
    history: [],
    instructions: "test",
    environment: "",
    model: { id: "glm-5.3", name: "GLM-5.3" },
    tools: [],
    builtinSubagents: false,
    confinement: "sandbox",
  };
  let text = "";
  const steps: string[] = [];
  const logs: string[] = [];
  const context: AgentContext = {
    reply: {
      beginThinking() {},
      thinking() {},
      beginText() {},
      text(delta) {
        text += delta;
      },
      tool() {},
      toolResult() {},
    },
    progress(update) {
      if (update.step) steps.push(update.step);
    },
    workdir: dir,
    signal: new AbortController().signal,
    log: (...args) => logs.push(args.join(" ")),
  };
  const outcome = await createAgent({ retryDelay }).run(request, context);
  /** The waits Pi actually used, from the runtime's retry log lines. */
  const waits = logs.flatMap((line) => {
    const match = /Retrying \(\d+\/\d+\) in (\d+) ms/.exec(line);
    return match ? [Number(match[1])] : [];
  });
  return { outcome, text, steps, waits };
}

test("a rate-limited run waits with the paced delays and completes", async () => {
  const requests = scriptModel([{ error: RATE_LIMITED }, { error: RATE_LIMITED }, { text: "done" }]);
  // Distinct waits per attempt, so the test sees which one Pi used.
  const { outcome, text, steps, waits } = await run((attempt) => 3 * attempt + 1);

  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(text, "done");
  assert.equal(requests(), 3);
  assert.deepEqual(waits, [4, 7], "Pi waited what the pacer chose for retries 1 and 2");
  assert.ok(
    steps.includes(`Rate limited; retrying in 1s (2/${MAX_RETRIES})`),
    `the agent panel names the rate limit: ${steps.join(" | ")}`
  );
});

test("a success starts the schedule over", async () => {
  // Rate limited, then a turn that goes through (a tool call), then rate
  // limited again: the second streak starts at the first wait.
  scriptModel([
    { error: RATE_LIMITED },
    { toolCall: "no_such_tool" },
    { error: RATE_LIMITED },
    { text: "done" },
  ]);
  const { outcome, waits } = await run((attempt) => 3 * attempt + 1);

  assert.deepEqual(outcome, { status: "completed" });
  assert.deepEqual(waits, [4, 4]);
});

test("a rate limit that outlasts every retry fails the run and says so", async () => {
  const requests = scriptModel([{ error: RATE_LIMITED }]);
  const { outcome, waits } = await run(() => 1);

  assert.equal(requests(), MAX_RETRIES + 1, "the first request and every retry");
  assert.equal(waits.length, MAX_RETRIES);
  assert.equal(outcome.status, "failed");
  assert.match(
    (outcome as { error: string }).error,
    /^429 .*RateLimit\.Exceeded.*kept rate limiting requests after several retries/
  );
});

test("an OpenCode Go usage limit is not waited out", async () => {
  const requests = scriptModel([
    { error: '429 {"type":"GoUsageLimitError","message":"Monthly usage limit reached."}' },
  ]);
  const { outcome, waits } = await run(() => 1);

  assert.equal(requests(), 1);
  assert.deepEqual(waits, []);
  assert.equal(outcome.status, "failed");
});
