// Commands never see a model credential: the real Claude Code against a
// scripted Messages API on localhost, with made-up credentials of three
// providers. The hook's PowerShell form is only checked as text.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Confinement } from "@apex/agent";

import { claudeEnv, credentialStaysInEnv, pipedCredential, withoutCredentials } from "../src/credentials.ts";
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

type Call = { name: string; input: Record<string, unknown> };
type Block = { type: string; content?: unknown };
type Request = { messages: { content: string | Block[] }[]; tools?: { name: string }[]; stream?: boolean };

/** The calls the scripted model makes, one per request with tools; then it answers. */
let calls: Call[] = [];
let step = 0;
/** What the model got back, of the run and its subagents. */
let results = new Set<string>();
/** The credentials requests came with. */
let signedIn = new Set<string>();

const api = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1 }));
    }
    for (const value of [req.headers["x-api-key"], req.headers.authorization]) if (value) signedIn.add(String(value));
    const request = JSON.parse(Buffer.concat(chunks).toString()) as Request;
    for (const { content } of request.messages) {
      if (typeof content === "string") continue;
      for (const block of content) if (block.type === "tool_result") results.add(JSON.stringify(block.content));
    }
    const call = request.tools?.length ? calls[step++] : undefined;
    const block = call ? { type: "tool_use", id: `toolu_${step}`, name: call.name, input: {} } : { type: "text", text: "" };
    const delta = call
      ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
      : { type: "text_delta", text: "ok" };
    const message = {
      id: `msg_${Math.random()}`,
      type: "message",
      role: "assistant",
      model: "claude-test",
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [],
      stop_reason: null,
      stop_sequence: null,
    };
    const events = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
});

const savedEnv = process.env;
let dir: string;
let base: NodeJS.ProcessEnv;

before(async () => {
  if (skip) return;
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "apex-claude-credentials-")));
  await mkdir(path.join(dir, "home"));
  await mkdir(path.join(dir, "work"));
  // Built from nothing: a failed assertion prints a command's environment.
  base = {
    PATH: savedEnv.PATH,
    HOME: path.join(dir, "home"),
    SHELL: "/bin/bash",
    TMPDIR: tmpdir(),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    // Other providers' credentials.
    OPENAI_API_KEY: "canary-openai",
    CODEX_AUTH_JSON: '{"tokens":{"access_token":"canary-chatgpt"}}',
    OPENCODE_API_KEY: "canary-opencode",
    ANTHROPIC_OAUTH_TOKEN: "canary-pi-only",
    // The workspace's own.
    DEPLOY_TOKEN: "workspace-value",
    APEX_WORKSPACE_ENV_NAMES: "DEPLOY_TOKEN",
  };
});

after(async () => {
  if (skip) return;
  process.env = savedEnv;
  api.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const bash = (command: string, more: Record<string, unknown> = {}): Call => ({
  name: "Bash",
  input: { command, description: "test", ...more },
});

async function run(credentials: Record<string, string>, script: Call[], confinement: Confinement = "sandbox") {
  process.env = { ...base, ...credentials };
  calls = script;
  step = 0;
  results = new Set();
  signedIn = new Set();
  const outcome = await createAgent().run(
    {
      prompt: "go",
      history: [],
      instructions: "",
      environment: "",
      model: { id: "claude-test", name: "Test" },
      tools: [],
      builtinSubagents: true,
      confinement,
    },
    {
      reply: { beginThinking() {}, thinking() {}, beginText() {}, text() {}, tool() {}, toolResult() {} },
      progress() {},
      workdir: path.join(dir, "work"),
      signal: AbortSignal.timeout(60_000),
      log() {},
    }
  );
  assert.deepEqual(outcome, { status: "completed" });
  return { output: [...results].join("\n"), signedIn: [...signedIn] };
}

/** The command's environment and that of its parent, which is Claude Code. */
const OWN_AND_PARENT = 'env; tr "\\0" "\\n" < /proc/$PPID/environ 2>/dev/null; true';

for (const [name, value, header] of [
  ["ANTHROPIC_API_KEY", "canary-anthropic", "canary-anthropic"],
  ["CLAUDE_CODE_OAUTH_TOKEN", "canary-anthropic", "Bearer canary-anthropic"],
] as const) {
  test(`${name} signs Claude Code in and is in no command's environment, nor in Claude Code's`, options, async () => {
    const { output, signedIn } = await run({ [name]: value }, [bash(OWN_AND_PARENT)]);
    assert.deepEqual(signedIn, [header]);
    assert.match(output, /PATH=/);
    assert.match(output, /DEPLOY_TOKEN=workspace-value/);
    assert.doesNotMatch(output, /canary/);
  });
}

test("with both, the API key is used and neither is shown", options, async () => {
  const { output, signedIn } = await run(
    { ANTHROPIC_API_KEY: "canary-key", CLAUDE_CODE_OAUTH_TOKEN: "canary-token" },
    [bash(OWN_AND_PARENT)]
  );
  assert.deepEqual(signedIn, ["canary-key"]);
  assert.doesNotMatch(output, /canary/);
});

test("nor in those of background commands and subagents", options, async () => {
  const { output } = await run({ ANTHROPIC_API_KEY: "canary-anthropic" }, [
    bash("env > background.txt; echo written >> background.txt", { run_in_background: true }),
    bash("until grep -q written background.txt; do sleep 0.1; done; cat background.txt"),
    { name: "Agent", input: { description: "test", prompt: "go", subagent_type: "general-purpose", run_in_background: false } },
    bash("env; echo from-subagent"),
  ]);
  assert.match(output, /written/);
  assert.match(output, /from-subagent/);
  assert.equal(output.match(/DEPLOY_TOKEN=workspace-value/g)?.length, 2);
  assert.doesNotMatch(output, /canary/);
});

test("ANTHROPIC_AUTH_TOKEN, which can't be piped, is unset before each command", options, async () => {
  const { output, signedIn } = await run({ ANTHROPIC_AUTH_TOKEN: "canary-gateway" }, [bash("env")]);
  assert.deepEqual(signedIn, ["Bearer canary-gateway"]);
  assert.match(output, /DEPLOY_TOKEN=workspace-value/);
  assert.doesNotMatch(output, /canary/);
});

test("guarded, no command sees one either", options, async (t) => {
  // Where Claude Code's sandbox can't run there is no shell, or each command fails.
  const { output } = await run({ ANTHROPIC_API_KEY: "canary-anthropic" }, [bash("env")], "workdir");
  t.diagnostic(/PATH=/.test(output) ? "ran in the sandbox" : "the sandbox doesn't work here: no command ran");
  assert.match(output, /DEPLOY_TOKEN=workspace-value|No such tool available|bwrap/);
  assert.doesNotMatch(output, /canary/);
});

test("with a token and a key, Claude Code only gets the one the run was told to use", (t) => {
  const names = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
  const before = names.map((name) => process.env[name]);
  t.after(() => names.forEach((name, i) => before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])));
  for (const name of names) process.env[name] = `made-up ${name}`;
  const given = (credential?: string) => pipedCredential(claudeEnv(credential), "linux").credential;
  assert.equal(given("CLAUDE_CODE_OAUTH_TOKEN"), "made-up CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(given("ANTHROPIC_API_KEY"), "made-up ANTHROPIC_API_KEY");
  assert.equal(given(), "made-up ANTHROPIC_API_KEY", "its own order");
});

test("on Windows the credential stays in the variable and commands unset it", () => {
  const env = { ANTHROPIC_API_KEY: "key", PATH: "x" };
  assert.deepEqual(pipedCredential(env, "win32"), { env });
  assert.equal(credentialStaysInEnv(env, "win32"), true);
  assert.equal(credentialStaysInEnv(env, "darwin"), false);
  assert.deepEqual(pipedCredential(env, "darwin"), {
    env: { PATH: "x", CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3" },
    credential: "key",
  });
  assert.equal(
    withoutCredentials("PowerShell", "Get-ChildItem Env:"),
    "Remove-Item -Path Env:ANTHROPIC_API_KEY,Env:ANTHROPIC_AUTH_TOKEN,Env:CLAUDE_CODE_OAUTH_TOKEN -ErrorAction SilentlyContinue; Get-ChildItem Env:"
  );
});
