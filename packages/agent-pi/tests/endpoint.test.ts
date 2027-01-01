// A run at one of the user's own OpenAI-compatible endpoints, with Pi's real
// client against a server on localhost: where the requests go, with which key
// and what they carry, for both APIs.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { AgentProgress, RequestEndpoint } from "@apex/agent";

import "./offline.ts";
import { createAgent } from "../src/index.ts";

type Request = { url: string; authorization?: string; session?: unknown; body: Record<string, unknown> };
const requests: Request[] = [];
let origin = "";
let dir = "";

const usage = { input_tokens: 11, output_tokens: 3, total_tokens: 14 };
const answer = (text: string) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

/** Both APIs' streams, each saying which one it is. */
const STREAMS: Record<string, unknown[]> = {
  "/v1/chat/completions": [
    { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "By chat" }, finish_reason: null }] },
    {
      id: "c",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
    },
  ],
  "/v1/responses": [
    { type: "response.created", response: { id: "r", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...answer(""), status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "By responses" },
    { type: "response.output_item.done", output_index: 0, item: answer("By responses") },
    { type: "response.completed", response: { id: "r", status: "completed", output: [answer("By responses")], usage } },
  ],
};

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    requests.push({ url: req.url!, authorization: req.headers.authorization, session: req.headers["x-session"], body: JSON.parse(raw || "{}") });
    const events = STREAMS[req.url!];
    if (!events) return void res.writeHead(404).end("{}");
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "apex-pi-endpoint-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

async function run(endpoint: Partial<RequestEndpoint>, thinking?: string) {
  requests.length = 0;
  const at: RequestEndpoint = { baseUrl: `${origin}/v1`, api: "responses", apiKey: "sk-own", model: "org/some-model", ...endpoint };
  let text = "";
  const stats: AgentProgress = {};
  const outcome = await createAgent({ retryDelay: () => 1 }).run(
    {
      prompt: "hello",
      history: [],
      instructions: "test",
      environment: "",
      model: { id: `${at.baseUrl}#${at.model}`, name: "Some model" },
      endpoint: at,
      ...(thinking && { thinking }),
      tools: [],
      builtinSubagents: false,
      confinement: "sandbox",
    },
    {
      reply: { beginThinking() {}, thinking() {}, beginText() {}, text: (delta) => void (text += delta), tool() {}, toolResult() {} },
      progress: (update) => void Object.assign(stats, update),
      workdir: dir,
      signal: new AbortController().signal,
      log() {},
    }
  );
  return { outcome, text, stats };
}

for (const [api, url, text] of [
  ["chat-completions", "/v1/chat/completions", "By chat"],
  ["responses", "/v1/responses", "By responses"],
] as const) {
  test(`a run at an endpoint that speaks ${api}`, async () => {
    const result = await run({ api, contextWindow: 32_000 });
    assert.deepEqual(result.outcome, { status: "completed" });
    assert.equal(result.text, text);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, url);
    assert.equal(requests[0].authorization, "Bearer sk-own");
    // The endpoint's own id for the model, not the catalog's.
    assert.equal(requests[0].body.model, "org/some-model");
    assert.equal(requests[0].body.reasoning ?? requests[0].body.reasoning_effort, undefined);
    assert.equal(result.stats.tokens?.input, 11);
    assert.equal(result.stats.context?.window, 32_000);
    // Its price isn't known, which isn't the same as free.
    assert.equal(result.stats.costUsd, undefined);
  });
}

test("a key is sent as it is, and none is needed", async () => {
  for (const apiKey of ["$HOME-key", "!echo pwned"]) {
    assert.deepEqual((await run({ apiKey })).outcome, { status: "completed" });
    assert.equal(requests[0].authorization, `Bearer ${apiKey}`);
  }
  assert.deepEqual((await run({ apiKey: "" })).outcome, { status: "completed" });
});

test("a service's own headers go with every request", async () => {
  for (const api of ["responses", "chat-completions"] as const) {
    await run({ api, service: "Some Service", headers: { "X-Session": "session-1" } });
    assert.deepEqual([requests[0].session, requests[0].authorization], ["session-1", "Bearer sk-own"]);
  }
});

test("a chosen level is asked for by the endpoint's name for it, and nothing without one", async () => {
  const efforts: RequestEndpoint["efforts"] = ["none", "low", "max"];
  const effort = () => (requests[0].body.reasoning as { effort?: string } | undefined)?.effort ?? requests[0].body.reasoning_effort;
  for (const api of ["responses", "chat-completions"] as const) {
    for (const [level, sent] of [["low", "low"], ["max", "max"], ["off", "none"], [undefined, undefined], ["high", undefined]] as const) {
      const { outcome, stats } = await run({ api, efforts }, level);
      assert.deepEqual(outcome, { status: "completed" });
      assert.equal(effort(), sent, `${api}: ${level}`);
      assert.equal(stats.thinking, sent ? level : "default");
    }
    await run({ api }, "low");
    assert.equal(effort(), undefined, "a service that doesn't say has none");
  }
});

test("the output limit is the endpoint's own, not a guess", async () => {
  await run({});
  assert.equal(requests[0].body.max_output_tokens, undefined);
  await run({ maxOutputTokens: 4_000 });
  assert.equal(requests[0].body.max_output_tokens, 4_000);
  await run({ api: "chat-completions", maxOutputTokens: 4_000 });
  assert.equal(requests[0].body.max_completion_tokens ?? requests[0].body.max_tokens, 4_000);
  assert.ok(!("store" in requests[0].body), "some services refuse fields they don't know");
});

test("a title is asked for at the same endpoint", async () => {
  requests.length = 0;
  const endpoint: RequestEndpoint = { baseUrl: `${origin}/v1`, api: "chat-completions", apiKey: "sk-own", model: "m" };
  const title = await createAgent().complete!(
    { instructions: "Name it.", prompt: "hello", model: { id: `${origin}/v1#m`, name: "m" }, maxTokens: 100, endpoint },
    { signal: new AbortController().signal, log() {} }
  );
  assert.equal(title, "By chat");
  assert.deepEqual([requests[0].url, requests[0].body.model], ["/v1/chat/completions", "m"]);
});
