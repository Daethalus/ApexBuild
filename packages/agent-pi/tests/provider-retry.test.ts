// Pi's HTTP-level retries, through the real provider code: a run on GLM-5.3
// (OpenCode Go, OpenAI-compatible) whose HTTP requests are answered here.
// Only `fetch` is replaced; the OpenAI SDK, Pi's provider retries, the
// session's retries and the run's outcome are the real ones.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import type { AgentContext, AgentRequest } from "@apex/agent";

import "./offline.ts";
import { createAgent } from "../src/index.ts";

type Reply = { status: 429; body: string; headers?: Record<string, string> } | { text: string };

const RATE_LIMITED =
  '{"type":"error","error":{"type":"RateLimit.Exceeded","message":"Rate limit exceeded. Please try again later."}}';
/** Only the type says usage limit: "Monthly usage limit reached" would be recognised by its text. */
const USAGE_LIMIT = '{"type":"GoUsageLimitError","message":"Usage limit reached. It resets in 4 hours."}';

let dir: string;
const saved = { ...process.env };
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "apex-pi-provider-retry-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.OPENCODE_API_KEY = "sk-go";
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  process.env = { ...saved };
  await rm(dir, { recursive: true, force: true });
});

/** A streamed chat completion answering `text`. */
function completion(text: string) {
  const chunk = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
  const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: "glm-5.3" };
  return new Response(
    chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
      chunk({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }) +
      "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

/** Answers the model's HTTP requests in order, one scripted reply each. */
function scriptHttp(replies: Reply[]) {
  let requests = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("/chat/completions")) return originalFetch(input, init);
    const next = replies[Math.min(requests++, replies.length - 1)];
    if ("text" in next) return completion(next.text);
    return new Response(next.body, {
      status: next.status,
      headers: { "content-type": "application/json", ...next.headers },
    });
  }) as typeof fetch;
  return () => requests;
}

async function run() {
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
  /** What was written, and where a block ended. */
  const writes: string[] = [];
  const logs: string[] = [];
  /** What the session's retries were asked to wait, per attempt. */
  const asked: (number | undefined)[] = [];
  const context: AgentContext = {
    reply: {
      beginThinking() {},
      thinking() {},
      beginText() {},
      text(delta) {
        text += delta;
        writes.push(delta);
      },
      endBlock: () => void writes.push("[end]"),
      tool() {},
      toolResult() {},
    },
    progress() {},
    workdir: dir,
    signal: new AbortController().signal,
    log: (...args) => logs.push(args.join(" ")),
  };
  const retryDelay = (_attempt: number, requestedMs?: number) => {
    asked.push(requestedMs);
    return 1;
  };
  const outcome = await createAgent({ retryDelay }).run(request, context);
  const sessionRetries = logs.filter((line) => /Retrying \(\d+\/\d+\)/.test(line)).length;
  return { outcome, text, writes, asked, sessionRetries };
}

test("the end of a streamed block is reported", async () => {
  scriptHttp([{ text: "done." }]);
  const { writes } = await run();

  // Pi's `text_end`, and once more when the message ends.
  assert.deepEqual(writes, ["done.", "[end]", "[end]"]);
});

test("a short retry-after is waited out inside the request", async () => {
  const requests = scriptHttp([
    { status: 429, body: RATE_LIMITED, headers: { "retry-after-ms": "50" } },
    { text: "done" },
  ]);
  const { outcome, text, sessionRetries } = await run();

  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(text, "done");
  assert.equal(requests(), 2);
  assert.equal(sessionRetries, 0, "Pi's HTTP-level retry handled it; the turn wasn't restarted");
});

test("a longer retry-after goes to the session's retries, which wait for it", async () => {
  const requests = scriptHttp([
    { status: 429, body: RATE_LIMITED, headers: { "retry-after": "45" } },
    { text: "done" },
  ]);
  const { outcome, asked, sessionRetries } = await run();

  assert.deepEqual(outcome, { status: "completed" });
  // Longer than the HTTP-level retries wait, so no second HTTP request there.
  assert.equal(requests(), 2);
  assert.equal(sessionRetries, 1);
  assert.deepEqual(asked, [45_000], "the session's wait was given the provider's ask");
});

test("a usage limit asking for hours fails at once and says why", async () => {
  // Pi rewords the error with the SDK's message alone, which loses the type
  // "GoUsageLimitError": only the length of the wait tells it from a throttle.
  const requests = scriptHttp([
    { status: 429, body: USAGE_LIMIT, headers: { "retry-after": "3600" } },
  ]);
  const { outcome, sessionRetries } = await run();

  assert.equal(requests(), 1);
  assert.equal(sessionRetries, 0);
  assert.equal(outcome.status, "failed");
  assert.match((outcome as { error: string }).error, /asked to wait 60m .*usage limit or quota/);
});

test("a usage limit without retry-after still fails without the session's retries", async () => {
  // The HTTP-level retries can't tell it from a throttle (both are 429s) and
  // try twice within about a second and a half; Pi's classifier then reads
  // "GoUsageLimitError" in the body and doesn't restart the turn.
  const requests = scriptHttp([{ status: 429, body: USAGE_LIMIT }]);
  const { outcome, sessionRetries } = await run();

  assert.equal(requests(), 3);
  assert.equal(sessionRetries, 0);
  assert.equal(outcome.status, "failed");
  assert.match((outcome as { error: string }).error, /GoUsageLimitError/);
});
