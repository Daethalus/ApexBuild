// End-to-end tests of how a turn ends while Claude Code still runs something
// in the background: the real SDK and Claude Code, against a scripted
// Anthropic API on localhost. Skipped where the SDK's Claude Code binary isn't
// installed for this platform, and on Windows (the commands are POSIX shell).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import "../../../scripts/test-env.ts";

import type { AgentContext, AgentProgress, AgentRequest } from "@apex/agent";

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
const skip =
  process.platform === "win32"
    ? "POSIX shell commands"
    : cliInstalled
      ? false
      : "Claude Code isn't installed for this platform";
/** Each test starts Claude Code and runs a turn or two of the mock model. */
const options = { skip, timeout: 90_000 };

type Block = {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: object;
  content?: unknown;
};
type ApiMessage = { role: string; content: string | Block[] };
type ApiRequest = { messages: ApiMessage[]; tools?: { name: string }[]; stream?: boolean };
type ToolCall = { tool: string; input: object };

/** What the scripted model answers to one main-loop request: text, or a tool call. */
type Script = (request: ApiRequest) => string | ToolCall;

const bash = (input: { command: string; description: string; run_in_background?: boolean }) => ({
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
      void readBody(req).then((body) => {
        if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: 1 }));
          return;
        }
        const request = JSON.parse(body) as ApiRequest;
        const mainLoop = request.tools?.some((t) => t.name === "Bash") ?? false;
        if (mainLoop) this.requests.push(request);
        const answer = mainLoop ? this.script(request) : "ok";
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
const text = (m: ApiMessage) =>
  typeof m.content === "string"
    ? m.content
    : m.content
        .map((b) => (b.type === "text" ? b.text : JSON.stringify(b.content ?? "")))
        .join(" ");
/** How many times the model has answered before this request. */
const turns = (r: ApiRequest) => r.messages.filter((m) => m.role === "assistant").length;

/** True while `pid` runs (a zombie, killed but not yet reaped, doesn't count). */
function alive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
  } catch {
    return process.platform !== "linux";
  }
}

const api = new MockApi();
const savedEnv = { ...process.env };
let configDir = "";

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
async function runTurn(savedSession?: string, signal = AbortSignal.timeout(60_000)) {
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
      tool() {},
      toolResult() {},
    },
    progress: (update) => {
      progress.push(update);
      if (update.tokens) usage.push({ tokens: update.tokens, costUsd: update.costUsd });
    },
    workdir,
    transcript,
    signal,
    log: (...args) => void logs.push(args.join(" ")),
  };
  const started = Date.now();
  try {
    const outcome = await createAgent().run(request, context);
    const seconds = (Date.now() - started) / 1000;
    const saved = await readFile(transcript, "utf8").catch(() => "");
    return { outcome, reply, writes, logs, usage, progress, seconds, transcript: saved };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a reply ends the turn and stops what still runs in the background", options, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-claude-pid-"));
  const pidFile = path.join(dir, "bg.pid");
  api.reset((r) => {
    if (turns(r) === 0) {
      // The command replaces its shell, so the pid it writes is the sleep's.
      return bash({
        command: `echo $$ > ${pidFile} && exec sleep 300`,
        description: "Test server",
        run_in_background: true,
      });
    }
    if (turns(r) === 1) return "FINAL ANSWER";
    return "WOKEN AGAIN";
  });
  try {
    const run = await runTurn();

    assert.deepEqual(run.outcome, { status: "completed" });
    assert.equal(run.reply, "FINAL ANSWER");
    // Nothing woke the model again, and the turn didn't wait for the command.
    assert.equal(api.requests.length, 2);
    assert.ok(run.seconds < 30, `the turn took ${run.seconds}s`);
    const stopped = 'stopping 1 background task(s) still running: "Test server"';
    assert.ok(run.logs.some((l) => l.includes(stopped)), run.logs.join("\n"));
    // The command is gone with Claude Code.
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(pid > 0);
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(pid), false, `background command ${pid} still runs`);
    // The transcript, saved for the next turn, has the reply.
    assert.match(run.transcript, /FINAL ANSWER/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a command that ends before the reply still reports to the model", options, async () => {
  api.reset((r) => {
    if (turns(r) === 0) {
      const command = "sleep 1; echo built";
      return bash({ command, description: "Build", run_in_background: true });
    }
    // Waits for the build the way a model would, then answers.
    if (turns(r) === 1) return bash({ command: "sleep 3; echo waited", description: "Wait" });
    return "DONE";
  });
  const run = await runTurn();

  assert.deepEqual(run.outcome, { status: "completed" });
  assert.ok(run.reply.endsWith("DONE"), run.reply);
  // Nothing was left running at the reply, so nothing was stopped.
  const stopped = "background task(s) still running";
  assert.ok(!run.logs.some((l) => l.includes(stopped)), run.logs.join("\n"));
  // The build's completion reached the model while it worked.
  const notice = /Background command "Build" completed/;
  const notified = api.requests.some((r) => r.messages.some((m) => notice.test(text(m))));
  assert.ok(notified, "the build's task notification didn't reach the model");
});

test("a turn without background work ends as before", options, async () => {
  api.reset(() => "HELLO");
  const run = await runTurn();

  assert.deepEqual(run.outcome, { status: "completed" });
  assert.equal(run.reply, "HELLO");
  // From the stream's `content_block_stop`.
  assert.deepEqual(run.writes, ["HELLO", "[end]"]);
  assert.equal(api.requests.length, 1);
  assert.ok(!run.logs.some((l) => l.includes("background task(s)")), run.logs.join("\n"));
});

test("continues from the transcript after losing both workdir and Claude config", options, async () => {
  api.reset(() => "The first answer.");
  const first = await runTurn();
  assert.deepEqual(first.outcome, { status: "completed" });
  // runTurn already removed the whole sandbox. Drop even the CLI's own copy.
  await rm(configDir, { recursive: true });
  await mkdir(configDir);
  api.reset(() => "The second answer.");
  const second = await runTurn(first.transcript);
  assert.deepEqual(second.outcome, { status: "completed" });
  assert.equal(api.requests.length, 1);
  const messages = api.requests[0].messages.filter((m) => m.role !== "system");
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.match(text(messages[0]), /go/);
  assert.match(text(messages[1]), /The first answer/);
  assert.match(text(messages[2]), /continue/);
});

/** The scripted API counts one token in and one out per request. */
const ONE_REQUEST = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 };

test("a resumed session reports only what each run used", options, async () => {
  api.reset(() => "HELLO");
  const first = await runTurn();
  assert.deepEqual(first.usage.at(-1)?.tokens, ONE_REQUEST);
  const cost = first.usage.at(-1)!.costUsd!;
  assert.ok(cost > 0);

  let saved = first.transcript;
  for (let i = 0; i < 2; i++) {
    const next = await runTurn(saved);
    assert.deepEqual(next.outcome, { status: "completed" });
    assert.deepEqual(next.usage.at(-1)?.tokens, ONE_REQUEST);
    assert.ok(Math.abs(next.usage.at(-1)!.costUsd! - cost) < 1e-9);
    saved = next.transcript;
  }
});

test("a stopped run reports what it used", options, async () => {
  const stop = new AbortController();
  api.reset(() => {
    setTimeout(() => stop.abort(), 1_000);
    return bash({ command: "sleep 60", description: "Wait" });
  });
  const run = await runTurn(undefined, stop.signal);
  assert.deepEqual(run.outcome, { status: "aborted" });
  assert.deepEqual(run.usage.at(-1)?.tokens, ONE_REQUEST);

  // The next run goes on from the stopped one's totals.
  api.reset(() => "HELLO");
  const next = await runTurn(run.transcript);
  assert.deepEqual(next.outcome, { status: "completed" });
  assert.deepEqual(next.usage.at(-1)?.tokens, ONE_REQUEST);
});

test("reports usage and the context while the run goes on", options, async () => {
  api.reset((r) => {
    api.cached = { cache_read_input_tokens: turns(r) * 1000, cache_creation_input_tokens: 500 };
    return turns(r) === 0 ? bash({ command: "true", description: "Nothing" }) : "DONE";
  });
  const run = await runTurn();
  assert.deepEqual(run.outcome, { status: "completed" });
  const [first] = run.usage;
  assert.deepEqual(first.tokens, { input: 1, cacheRead: 0, cacheWrite: 500, output: 1 }, "after the first response");
  assert.equal(first.costUsd, undefined, "the cost comes with the result");
  assert.deepEqual(run.usage.at(-1)?.tokens, { input: 2, cacheRead: 1000, cacheWrite: 1000, output: 2 });
  assert.ok(run.usage.at(-1)!.costUsd! > 0);

  const contexts = run.progress.flatMap((update) => update.context ?? []);
  assert.equal(contexts[0].tokens, 502);
  const known = contexts.findIndex((context) => context.window);
  assert.equal(contexts[known].tokens, 502, "the window is known once the first tool ran");
  assert.equal(contexts.at(-1)?.tokens, 1502, "the last response's, not the run's");
  assert.ok(contexts.at(-1)?.window);
});

test("reports that Claude Code summarized the conversation", options, async () => {
  api.reset((r) => {
    const first = api.requests.length === 1;
    api.cached = first ? { cache_read_input_tokens: 990_000 } : {};
    return first ? bash({ command: "true", description: "Nothing" }) : "DONE";
  });
  const run = await runTurn();
  assert.deepEqual(run.outcome, { status: "completed" });
  assert.ok(run.progress.some((update) => update.step === "Summarizing the conversation"));
  assert.equal(run.progress.findLast((update) => update.compactions)?.compactions, 1);
  assert.equal(run.progress.findLast((update) => update.context)?.context?.tokens, 2);
});
