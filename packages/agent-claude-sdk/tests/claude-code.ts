// The real SDK and Claude Code against a scripted Anthropic API on localhost,
// for the tests of how a turn goes.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import "../../../scripts/test-env.ts";

import type { AgentContext, AgentProgress, AgentRequest, AgentSteering } from "@apex/agent";

import { createAgent } from "../src/index.ts";

const require = createRequire(import.meta.url);
const cliInstalled = ["", "-musl"].some((suffix) => {
  const platform = `${process.platform}-${process.arch}${suffix}`;
  try {
    require.resolve(`@anthropic-ai/claude-agent-sdk-${platform}/package.json`);
    return true;
  } catch {
    return false;
  }
});
export const skip =
  process.platform === "win32"
    ? "POSIX shell commands"
    : cliInstalled
      ? false
      : "Claude Code isn't installed for this platform";
/** Each test starts Claude Code and runs a turn or two of the mock model. */
export const options = { skip, timeout: 90_000 };

type Block = {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: object;
  content?: unknown;
};
export type ApiMessage = { role: string; content: string | Block[] };
export type ApiRequest = { messages: ApiMessage[]; tools?: { name: string }[]; stream?: boolean };
type ToolCall = { tool: string; input: object };
/** Text that takes a while to write. */
type SlowText = { words: string[]; everyMs: number };
/** An error instead of an answer. */
type Failure = { status: number };

/** What the scripted model answers to one main-loop request: text, or a tool call. */
type Script = (request: ApiRequest) => string | ToolCall | SlowText | Failure;

export const bash = (input: { command: string; description: string; run_in_background?: boolean }) => ({
  tool: "Bash",
  input,
});

/**
 * A scripted Messages API. `script` answers the requests of the run's main
 * loop (those offering the Bash tool); every other request gets a plain "ok".
 */
class MockApi {
  server: Server;
  script: Script = () => "ok";
  /** Main-loop requests seen since the last `reset()`. */
  requests: ApiRequest[] = [];
  /** What a main-loop request says it used, on top of one token in and one out. */
  cached: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number } = {};

  constructor() {
    this.server = createServer((req, res) => {
      void readBody(req).then(async (body) => {
        if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: 1 }));
          return;
        }
        const request = JSON.parse(body) as ApiRequest;
        const mainLoop = request.tools?.some((t) => t.name === "Bash") ?? false;
        if (mainLoop) this.requests.push(request);
        const answer = mainLoop ? this.script(request) : "ok";
        if (typeof answer === "object" && "status" in answer) {
          res.writeHead(answer.status, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Scripted failure" } }));
          return;
        }
        if (typeof answer === "object" && "words" in answer) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const events = sse([{ type: "text", text: answer.words.join("") }], "end_turn", {}).split("\n\n");
          // The start of the message and of its text, the words one by one, then the end.
          for (const event of events.slice(0, 2)) res.write(`${event}\n\n`);
          for (const word of answer.words) {
            const delta = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } };
            res.write(`event: content_block_delta\ndata: ${JSON.stringify(delta)}\n\n`);
            await sleep(answer.everyMs);
          }
          res.end(events.slice(3).join("\n\n"));
          return;
        }
        const content: Block[] =
          typeof answer === "string"
            ? [{ type: "text", text: answer }]
            : [{ type: "tool_use", id: `toolu_${++ids}`, name: answer.tool, input: answer.input }];
        const stop = typeof answer === "string" ? "end_turn" : "tool_use";
        if (request.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(sse(content, stop, mainLoop ? this.cached : {}));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ...messageShell(), content, stop_reason: stop }));
        }
      });
    });
  }

  get url() {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  reset(script: Script) {
    this.script = script;
    this.requests = [];
    this.cached = {};
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => resolve(body));
  });
}

let ids = 0;
function messageShell() {
  return {
    id: `msg_${++ids}`,
    type: "message",
    role: "assistant",
    model: "claude-test",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

/** `content` as a Messages API event stream. */
function sse(content: Block[], stop: string, cached: object): string {
  const shell = messageShell();
  Object.assign(shell.usage, cached);
  const events: object[] = [
    { type: "message_start", message: { ...shell, content: [], stop_reason: null } },
  ];
  content.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }
      );
    } else {
      const partial_json = JSON.stringify(block.input);
      events.push(
        { type: "content_block_start", index, content_block: { ...block, input: {} } },
        { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } }
      );
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" }
  );
  return events
    .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
}

/** A message's text, tool results included. */
export const text = (m: ApiMessage) =>
  typeof m.content === "string"
    ? m.content
    : m.content
        .map((b) => (b.type === "text" ? b.text : JSON.stringify(b.content ?? "")))
        .join(" ");
/** How many times the model has answered before this request. */
export const turns = (r: ApiRequest) => r.messages.filter((m) => m.role === "assistant").length;

export const api = new MockApi();
const savedEnv = { ...process.env };
export let configDir = "";

before(async () => {
  if (skip) return;
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  configDir = await mkdtemp(path.join(tmpdir(), "apex-claude-config-"));
  // Only the mock: none of the host's (or an enclosing Claude Code's) settings.
  for (const name of Object.keys(process.env)) {
    if (/^(CLAUDE|ANTHROPIC)/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: "sk-ant-test",
    CLAUDE_CONFIG_DIR: configDir,
  });
});

after(async () => {
  if (skip) return;
  process.env = savedEnv;
  api.server.close();
  await rm(configDir, { recursive: true, force: true });
});

/** One sandbox turn of the agent, its reply and diagnostics; cleans up after itself. */
export async function runTurn(
  savedSession?: string,
  signal = AbortSignal.timeout(60_000),
  steering?: AgentSteering
) {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-claude-run-"));
  const workdir = path.join(dir, "work");
  const transcript = path.join(dir, "transcript.jsonl");
  await mkdir(workdir);
  const previous = path.join(dir, "previous.jsonl");
  if (savedSession) await writeFile(previous, savedSession);
  const request: AgentRequest = {
    prompt: savedSession ? "continue" : "go",
    ...(savedSession && { resume: { transcript: previous, covered: 0 } }),
    history: [],
    instructions: "",
    environment: "",
    model: { id: "claude-test", name: "Test" },
    tools: [],
    builtinSubagents: false,
    confinement: "sandbox",
  };
  let reply = "";
  /** What was written, and where a block ended. */
  const writes: string[] = [];
  const results: string[] = [];
  const logs: string[] = [];
  const usage: AgentProgress[] = [];
  const progress: AgentProgress[] = [];
  const context: AgentContext = {
    reply: {
      beginThinking() {},
      thinking() {},
      beginText() {},
      text: (delta) => {
        reply += delta;
        writes.push(delta);
      },
      endBlock: () => void writes.push("[end]"),
      tool: (tool) => {
        if (tool.state === "input-available") writes.push(`[${tool.name}]`);
      },
      toolResult: (_id, output) => void results.push(output),
      userMessageRead: (id) => void writes.push(`[read ${id}]`),
    },
    progress: (update) => {
      progress.push(update);
      if (update.tokens) usage.push({ tokens: update.tokens, costUsd: update.costUsd });
    },
    workdir,
    transcript,
    ...(steering && { steering }),
    signal,
    log: (...args) => void logs.push(args.join(" ")),
  };
  const started = Date.now();
  try {
    const outcome = await createAgent().run(request, context);
    const seconds = (Date.now() - started) / 1000;
    const saved = await readFile(transcript, "utf8").catch(() => "");
    return { outcome, reply, writes, results, logs, usage, progress, seconds, transcript: saved };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
