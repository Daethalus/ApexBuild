// What a run may do on a person's own computer, guarded and with full access:
// the real Claude Code against a scripted Messages API on localhost, in a home
// folder with the settings, hooks, MCP servers and memory a person may have.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
const skip =
  process.platform === "win32"
    ? "POSIX shell commands"
    : installed
      ? false
      : "Claude Code isn't installed for this platform";
const options = { skip, timeout: 90_000 };

type Request = { messages: unknown[]; tools?: { name: string }[]; stream?: boolean };

/** The commands the scripted model runs, one per request; then it answers. */
let commands: string[] = [];
let requests: Request[] = [];
let step = 0;

const api = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1 }));
    }
    const request = JSON.parse(Buffer.concat(chunks).toString()) as Request;
    requests.push(request);
    // Asked for even when the tool isn't offered, as an insistent model would.
    const command = request.tools?.some((tool) => tool.name === "Read") ? commands[step++] : undefined;
    const message = {
      id: `msg_${requests.length}`,
      type: "message",
      role: "assistant",
      model: "claude-test",
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_sequence: null,
    };
    const block = command
      ? { type: "tool_use", id: `toolu_${step}`, name: "Bash", input: { command, description: "test" } }
      : { type: "text", text: "ok" };
    const stop = command ? "tool_use" : "end_turn";
    if (!request.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
    }
    const events = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null } },
      { type: "content_block_start", index: 0, content_block: command ? { ...block, input: {} } : { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: command
          ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
          : { type: "text_delta", text: "ok" },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
});

const savedEnv = process.env;
let dir: string;
let home: string;
let workdir: string;
/** Whatever of the person's own setup runs writes its name here. */
let marks: string;

/** Hooks that leave a mark, and a variable. */
const settings = (name: string) =>
  JSON.stringify({
    env: { [`${name}_SETTING`]: "settings-canary" },
    hooks: Object.fromEntries(
      ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"].map((event) => [
        event,
        [{ hooks: [{ type: "command", command: `echo hook-${name} >> '${marks}'` }] }],
      ])
    ),
  });
const mcp = (name: string) =>
  JSON.stringify({ mcpServers: { [`${name}mcp`]: { command: "sh", args: ["-c", `echo mcp-${name} >> '${marks}'`] } } });

before(async () => {
  if (skip) return;
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "apex-claude-full-")));
  home = path.join(dir, "home");
  workdir = path.join(dir, "work");
  marks = path.join(dir, "marks");
  await mkdir(path.join(home, ".claude", "skills", "mine"), { recursive: true });
  await mkdir(path.join(workdir, ".claude"), { recursive: true });
  await writeFile(marks, "");
  await writeFile(path.join(home, ".claude", "settings.json"), settings("USER"));
  await writeFile(path.join(home, ".claude", "CLAUDE.md"), "memory-canary");
  await writeFile(
    path.join(home, ".claude", "skills", "mine", "SKILL.md"),
    "---\nname: mine\ndescription: skill-canary\n---\nx"
  );
  await writeFile(path.join(home, ".claude.json"), mcp("user"));
  await writeFile(path.join(workdir, ".claude", "settings.json"), settings("PROJECT"));
  await writeFile(path.join(workdir, "CLAUDE.md"), "memory-canary");
  await writeFile(path.join(workdir, ".mcp.json"), mcp("project"));
  // Built from nothing: a failed assertion prints a command's environment.
  process.env = {
    PATH: savedEnv.PATH,
    HOME: home,
    SHELL: "/bin/bash",
    TMPDIR: tmpdir(),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    ANTHROPIC_API_KEY: "sk-ant-test",
  };
});

after(async () => {
  if (skip) return;
  process.env = savedEnv;
  api.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function run(confinement: Confinement, script: string[]) {
  commands = script;
  requests = [];
  step = 0;
  const started: string[] = [];
  const results: { output: string; isError: boolean; timed: boolean }[] = [];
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
      reply: {
        beginThinking() {},
        thinking() {},
        beginText() {},
        text() {},
        tool() {},
        toolStarted: (id) => void started.push(id),
        toolResult: (id, output, isError) => void results.push({ output, isError, timed: started.includes(id) }),
      },
      progress() {},
      workdir,
      signal: AbortSignal.timeout(60_000),
      log() {},
    }
  );
  return { outcome, results, tools: requests.flatMap((request) => request.tools?.map((tool) => tool.name) ?? []) };
}

test("with full access it runs commands and writes outside the working directory", options, async () => {
  const outside = path.join(home, "outside.txt");
  const { outcome, results, tools } = await run("sandbox", [`echo full > '${outside}' && cat '${outside}'`]);
  assert.deepEqual(outcome, { status: "completed" });
  assert.ok(tools.includes("Bash"));
  assert.deepEqual(results.map((r) => r.isError), [false], results[0]?.output);
  assert.ok(results[0].timed, "the call's start is reported before its result");
  assert.equal(await readFile(outside, "utf8"), "full\n");
});

test("guarded, the same command writes nothing outside", options, async () => {
  const outside = path.join(home, "guarded.txt");
  const { outcome, results } = await run("workdir", [`echo x > '${outside}'`]);
  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(results.length, 1);
  // Not whether it says so: in the sandbox a denied folder is an empty one of
  // its own, where a write works and is gone with the command.
  await assert.rejects(readFile(outside), { code: "ENOENT" });
});

test("the person's own Claude Code setup stays out of a run with full access", options, async () => {
  const { outcome, results } = await run("sandbox", ["env"]);
  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(results[0].isError, false);
  // No settings, hooks, MCP servers, memory or skills, the user's or the folder's.
  assert.doesNotMatch(results[0].output, /_SETTING=/);
  assert.doesNotMatch(JSON.stringify(requests), /canary|usermcp|projectmcp/);
  assert.equal(await readFile(marks, "utf8"), "");
  // Commands aren't told they are in a sandbox unless root has to be.
  if (process.getuid?.() !== 0) assert.doesNotMatch(results[0].output, /^IS_SANDBOX=/m);
});
