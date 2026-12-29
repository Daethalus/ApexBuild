// Agents' commits and pull requests don't name Claude: what the real Claude
// Code tells the model, sent to a Messages API on localhost.
import "../../../scripts/test-env.ts";

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Confinement } from "@apex/agent";

import { createAgent } from "../src/index.ts";

const require = createRequire(import.meta.url);
const installed = ["", "-musl"].some((suffix) => {
  try {
    require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`);
    return true;
  } catch {
    return false;
  }
});
const options = { skip: !installed && "Claude Code isn't installed for this platform", timeout: 90_000 };

/** The bodies of the model requests: system prompt, tools and messages. */
let requests: string[] = [];

const api = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1 }));
    }
    requests.push(body);
    const message = {
      id: `msg_${requests.length}`,
      type: "message",
      role: "assistant",
      model: "claude-test",
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_sequence: null,
    };
    const events = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
});

const savedEnv = { ...process.env };
let dir = "";

before(async () => {
  if (!installed) return;
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  dir = await mkdtemp(path.join(tmpdir(), "apex-claude-attribution-"));
  // None of the host's (or an enclosing Claude Code's) settings.
  for (const name of Object.keys(process.env)) {
    if (/^(CLAUDE|ANTHROPIC)/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    ANTHROPIC_API_KEY: "sk-ant-test",
    CLAUDE_CONFIG_DIR: path.join(dir, "config"),
  });
});

after(async () => {
  if (!installed) return;
  process.env = savedEnv;
  api.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

for (const confinement of ["sandbox", "workdir"] satisfies Confinement[]) {
  test(`the model isn't told to credit Claude in commits (${confinement})`, options, async () => {
    requests = [];
    const workdir = path.join(dir, confinement);
    await mkdir(workdir);
    const outcome = await createAgent().run(
      {
        prompt: "go",
        history: [],
        instructions: "",
        environment: "",
        model: { id: "claude-test", name: "Test" },
        tools: [],
        builtinSubagents: false,
        confinement,
      },
      {
        reply: { beginThinking() {}, thinking() {}, beginText() {}, text() {}, tool() {}, toolResult() {} },
        progress() {},
        workdir,
        signal: AbortSignal.timeout(60_000),
        log() {},
      }
    );
    assert.deepEqual(outcome, { status: "completed" });
    assert.ok(requests.length);
    for (const request of requests) assert.doesNotMatch(request, /Co-Authored-By|Generated with/i);
  });
}
