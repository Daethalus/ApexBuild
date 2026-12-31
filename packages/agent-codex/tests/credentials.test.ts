// Commands never see a model credential: the real Codex binary against a fake
// Responses API, with made-up credentials of three providers. In guarded mode
// the same is tried harder in `guarded.test.ts`, where its sandbox works.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Confinement } from "@apex/agent";

import { codexBinary, codexInstalled } from "../src/catalog.ts";
import { codexEnv, createCodexHome, removeCodexHome } from "../src/home.ts";
import { createAgent } from "../src/index.ts";
import { fakeResponses, type ToolCall } from "./fake-responses.ts";

const skip =
  process.platform === "win32"
    ? "POSIX shell commands"
    : codexInstalled()
      ? false
      : "The Codex binary isn't installed for this platform.";
const options = { skip, timeout: 90_000 };

let dir: string;
let workdir: string;

before(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "apex-codex-credentials-")));
  workdir = path.join(dir, "work");
  await mkdir(workdir);
  await mkdir(path.join(dir, "home"));
  // A login shell reads it; Codex may keep a snapshot of the result.
  await writeFile(path.join(dir, "home", ".bashrc"), "export FROM_BASHRC=1\n");
  // Built from nothing: a failed assertion prints a command's environment.
  // This file has a process of its own, so it isn't restored.
  process.env = {
    PATH: process.env.PATH,
    HOME: path.join(dir, "home"),
    SHELL: "/bin/bash",
    TMPDIR: tmpdir(),
    ANTHROPIC_API_KEY: "canary-anthropic",
    CLAUDE_CODE_OAUTH_TOKEN: "canary-claude",
    OPENAI_API_KEY: "canary-openai",
    CODEX_ACCESS_TOKEN: "canary-access",
    CODEX_AUTH_JSON: '{"auth_mode":"chatgpt","tokens":{"access_token":"canary-chatgpt"}}',
    OPENCODE_API_KEY: "canary-opencode",
    DEPLOY_TOKEN: "workspace-value",
    APEX_WORKSPACE_ENV_NAMES: "DEPLOY_TOKEN",
  };
});

after(() => rm(dir, { recursive: true, force: true }));

const shell = (cmd: string, more: Record<string, unknown> = {}): ToolCall => ({
  name: "exec_command",
  arguments: { cmd, ...more },
});

/** Everything the model of one run, and of its subagents, was sent. */
async function run(calls: ToolCall[], confinement: Confinement = "sandbox", subagents = false) {
  const fake = await fakeResponses({ kind: "calls", calls, answer: "Done." });
  process.env.APEX_CODEX_GO_BASE_URL = fake.baseUrl;
  process.env.APEX_CODEX_GO_MODELS_URL = fake.modelsUrl;
  try {
    const outcome = await createAgent().run(
      {
        prompt: "Go",
        history: [],
        instructions: "You are a test agent.",
        environment: "",
        model: { id: "kimi-k3", name: "Kimi K3" },
        tools: [],
        builtinSubagents: subagents,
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
    const outputs = fake.requests.flatMap((request) =>
      request.input.filter((item) => String(item.type).endsWith("_call_output")).map((item) => JSON.stringify(item.output))
    );
    // The threads whose commands ran: the run and its subagents.
    const ran = fake.requests.filter((request) => JSON.stringify(request.input).includes("PATH="));
    const threads = new Set(ran.map((request) => (request.body.client_metadata as { "x-codex-window-id"?: string })["x-codex-window-id"])).size;
    return { outcome, output: [...new Set(outputs)].join("\n"), threads };
  } finally {
    await fake.close();
  }
}

test("no command sees a credential, in its environment or Codex's", options, async () => {
  const { outcome, output } = await run([
    shell("env"),
    shell("env", { login: true }),
    // Codex is the parent. As root this can always be read, so only names are asked for.
    shell("tr '\\0' '\\n' < /proc/$PPID/environ | grep canary | cut -d= -f1; echo checked"),
    shell("(env > background.txt; echo written >> background.txt) & wait; cat background.txt"),
  ]);
  assert.deepEqual(outcome, { status: "completed" });
  assert.match(output, /PATH=/);
  assert.match(output, /DEPLOY_TOKEN=workspace-value/);
  assert.match(output, /written/);
  assert.doesNotMatch(output, /canary|CODEX_HOME=/);
  // Codex has the one key it needs, and no other.
  assert.doesNotMatch(output, /(ANTHROPIC|CLAUDE|OPENAI|CODEX)_\w*(KEY|TOKEN|AUTH_JSON)/);
});

test("nor does a subagent's", options, async () => {
  // The subagent and the run take the later calls in whichever order they ask.
  const { outcome, output, threads } = await run(
    [
      { namespace: "multi_agent_v1", name: "spawn_agent", arguments: { message: "Go" } },
      ...Array.from({ length: 4 }, () => shell("env; sleep 0.5")),
    ],
    "sandbox",
    true
  );
  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(threads, 2, "the run and its subagent both ran a command");
  assert.match(output, /DEPLOY_TOKEN=workspace-value/);
  assert.doesNotMatch(output, /canary/);
});

test("nor a guarded one", options, async (t) => {
  const { outcome, output } = await run([shell("env")], "workdir");
  if (outcome.status === "failed") return t.skip(outcome.error);
  assert.match(output, /DEPLOY_TOKEN=workspace-value/);
  assert.doesNotMatch(output, /canary/);
});

test("Codex itself gets the credentials of the provider that serves the run", { skip }, async () => {
  const home = { dir: "/nowhere" };
  const held = (provider: "openai" | "opencode-go") =>
    Object.entries(codexEnv(home, provider)).flatMap(([name, value]) => (value.includes("canary") ? [name] : []));
  assert.deepEqual(held("opencode-go"), ["OPENCODE_API_KEY"]);
  assert.deepEqual(held("openai"), ["CODEX_ACCESS_TOKEN"]);

  // The ChatGPT sign-in is only on disk when the run signs in with it.
  const authFile = async (provider: "openai" | "opencode-go") => {
    const created = await createCodexHome({ provider, model: "m", instructions: "hi", builtinSubagents: false });
    try {
      return await readFile(created.authFile, "utf8").catch(() => null);
    } finally {
      await removeCodexHome(created);
    }
  };
  assert.equal(await authFile("opencode-go"), null);
  assert.equal(await authFile("openai"), null, "the API key is used");
  const key = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.match((await authFile("openai")) ?? "", /canary-chatgpt/);
  } finally {
    process.env.OPENAI_API_KEY = key;
  }
});

test("an OpenAI key signs Codex in over its protocol: no file and no environment has it", options, async () => {
  const search = [
    // Codex is the parent, and its environment says where its home is.
    `environment=$(tr '\\0' '\\n' < /proc/$PPID/environ)`,
    `home=$(echo "$environment" | sed -n 's/^CODEX_HOME=//p')`,
    `test -f "$home/config.toml" && echo "home found"`,
    // A pattern that doesn't find this command, which the home does have.
    `echo "in files: $(grep -rl 'canary-open[a]i' "$home" | wc -l)"`,
    `echo "in its environment: $(echo "$environment" | grep -c canary)"`,
  ];
  const fake = await fakeResponses({ kind: "calls", calls: [shell(search.join("; "))], answer: "Done." });
  // Codex itself, told where its OpenAI is.
  const wrapper = path.join(dir, "codex.sh");
  await writeFile(wrapper, `#!/bin/sh\nexec '${codexBinary()}' "$@" -c 'openai_base_url="${fake.baseUrl}"'\n`, { mode: 0o755 });
  const saved = { ...process.env };
  Object.assign(process.env, { APEX_CODEX_PATH: wrapper });
  delete process.env.CODEX_ACCESS_TOKEN;
  const outputs: string[] = [];
  try {
    const outcome = await createAgent().run(
      {
        prompt: "Go",
        history: [],
        instructions: "You are a test agent.",
        environment: "",
        model: { id: "gpt-6-sol", name: "GPT-6 Sol" },
        tools: [],
        builtinSubagents: false,
        confinement: "sandbox",
      },
      {
        reply: { beginThinking() {}, thinking() {}, beginText() {}, text() {}, tool() {}, toolResult: (_id, output) => void outputs.push(output) },
        progress() {},
        workdir,
        signal: AbortSignal.timeout(60_000),
        log() {},
      }
    );
    assert.deepEqual(outcome, { status: "completed" });
    assert.deepEqual([...new Set(fake.requests.map((request) => request.authorization))], ["Bearer canary-openai"]);
    assert.match(outputs[0], /home found\nin files: 0\nin its environment: 0/);
  } finally {
    process.env = saved;
    await fake.close();
  }
});
