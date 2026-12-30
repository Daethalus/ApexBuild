// What a run may do on a person's own computer, guarded and with full access:
// Pi's real tools, called by a scripted model.
import "./offline.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { Confinement } from "@apex/agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createPowerShellToolDefinition, ModelRuntime } from "@earendil-works/pi-coding-agent";

import { createAgent, shellToolOptions } from "../src/index.ts";

const dir = await mkdtemp(path.join(tmpdir(), "apex-pi-full-"));
const home = path.join(dir, "home");
const workdir = path.join(dir, "work");
await mkdir(path.join(home, ".pi", "agent"), { recursive: true });
await mkdir(workdir);
await writeFile(path.join(home, ".pi", "agent", "AGENTS.md"), "memory-canary");
await writeFile(path.join(home, ".pi", "agent", "settings.json"), JSON.stringify({ shellPath: "/nowhere/sh" }));
// Built from nothing; this file has a process of its own, so it isn't restored.
process.env = {
  PATH: process.env.PATH,
  HOME: home,
  PI_OFFLINE: "1",
  OPENCODE_API_KEY: "canary-opencode",
  OPENAI_API_KEY: "canary-openai",
  CODEX_AUTH_JSON: '{"tokens":{"access_token":"canary-chatgpt"}}',
  CLAUDE_CODE_OAUTH_TOKEN: "canary-claude",
  DEPLOY_TOKEN: "workspace-value",
};

after(() => rm(dir, { recursive: true, force: true }));

/** One run whose model calls `bash` with `command`, then answers. */
async function run(confinement: Confinement, command: string) {
  let requests = 0;
  const contexts: unknown[] = [];
  ModelRuntime.prototype.streamSimple = function (model, context) {
    contexts.push(context);
    const call = requests++ === 0;
    const message: AssistantMessage = {
      role: "assistant",
      content: call
        ? [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command } }]
        : [{ type: "text", text: "done" }],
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
      stopReason: call ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    const stream = new AssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason as "stop", message });
    stream.end(message);
    return stream;
  };
  const started: string[] = [];
  const results: { output: string; isError: boolean; timed: boolean }[] = [];
  const outcome = await createAgent().run(
    {
      prompt: "go",
      history: [],
      instructions: "test",
      environment: "",
      model: { id: "glm-5.3", name: "GLM-5.3" },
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
      signal: AbortSignal.timeout(30_000),
      log() {},
    }
  );
  assert.deepEqual(outcome, { status: "completed" });
  return { results, seen: JSON.stringify(contexts) };
}

test("with full access it has a shell and writes outside the working directory", { skip: process.platform === "win32" && "POSIX shell commands" }, async () => {
  const outside = path.join(home, "outside.txt");
  const { results, seen } = await run("sandbox", `echo full > '${outside}' && cat '${outside}'`);
  assert.deepEqual(results.map((r) => r.isError), [false], results[0]?.output);
  assert.ok(results[0].timed, "the call's start is reported before its result");
  assert.equal(await readFile(outside, "utf8"), "full\n");
  // The person's own Pi setup (instructions, another shell) isn't used.
  assert.doesNotMatch(seen, /memory-canary/);
});

test("its commands see no provider's credentials, and the workspace's variables", { skip: process.platform === "win32" && "POSIX shell commands" }, async () => {
  const { results } = await run("sandbox", "env; (env > background.txt) & wait; cat background.txt");
  assert.equal(results[0].isError, false);
  assert.equal(results[0].output.match(/DEPLOY_TOKEN=workspace-value/g)?.length, 2);
  assert.doesNotMatch(results[0].output, /canary/);
});

test("nor would PowerShell's, which has the same hook", async () => {
  const seen: NodeJS.ProcessEnv[] = [];
  const tool = createPowerShellToolDefinition(workdir, {
    ...shellToolOptions,
    // PowerShell itself isn't here: see what it would be started with.
    operations: { exec: async (_command, _cwd, options) => (seen.push(options.env!), { exitCode: 0 }) },
  });
  await tool.execute("call_1", { command: "Get-ChildItem Env:" }, undefined, undefined, undefined as never);
  assert.equal(seen[0].DEPLOY_TOKEN, "workspace-value");
  assert.doesNotMatch(JSON.stringify(seen), /canary/);
});

test("guarded it has no shell", async () => {
  const outside = path.join(home, "guarded.txt");
  const { results } = await run("workdir", `echo x > '${outside}'`);
  assert.deepEqual(results.map((r) => r.isError), [true]);
  assert.match(results[0].output, /bash/);
  await assert.rejects(readFile(outside), { code: "ENOENT" });
});
