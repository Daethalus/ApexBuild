import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../../scripts/test-env.ts";

import type { AgentTool } from "@apex/agent";

import { codexBinary } from "../src/catalog.ts";
import { codexEnv, createCodexHome, refreshedAuthJson, removeCodexHome, watchAuth } from "../src/home.ts";

const AUTH = JSON.stringify({
  auth_mode: "chatgpt",
  tokens: { access_token: "access", refresh_token: "refresh" },
  last_refresh: "2026-12-01T00:00:00Z",
});

const cleanup = async (home: Awaited<ReturnType<typeof createCodexHome>>) => {
  delete process.env.CODEX_AUTH_JSON;
  await removeCodexHome(home);
};

test("writes a private home with the provider, instructions and the ChatGPT sign-in", async () => {
  process.env.CODEX_AUTH_JSON = AUTH;
  const home = await createCodexHome({
    provider: "openai",
    model: "gpt-6.3-astra",
    instructions: "You are a test agent.\n\nBe brief.",
    builtinSubagents: false,
  });
  try {
    const config = await readFile(home.configFile, "utf8");
    assert.match(config, /model_provider = "openai"/);
    assert.match(config, /^model_reasoning_summary = "auto"$/m);
    assert.match(config, /model = "gpt-6.3-astra"/);
    assert.match(config, /sandbox_mode = "danger-full-access"/);
    assert.match(config, /model_instructions_file = /);
    assert.match(config, /agents.enabled = false/);
    assert.doesNotMatch(config, /model_providers\.opencode-go/);

    const instructions = await readFile(home.instructionsFile, "utf8");
    assert.match(instructions, /You are a test agent\./);
    assert.match(instructions, /Be brief\./);

    const auth = JSON.parse(await readFile(home.authFile, "utf8"));
    assert.equal(auth.tokens.refresh_token, "refresh");
    assert.equal((await stat(home.authFile)).mode & 0o777, 0o600);

    const env = codexEnv(home, "openai");
    assert.equal(env.CODEX_HOME, home.dir);
    assert.equal(env.CODEX_AUTH_JSON, undefined, "the token bundle isn't in the shell's environment");
    assert.equal(env.OPENAI_API_KEY, process.env.OPENAI_API_KEY);

    // Unchanged: no reason to write it back.
    assert.equal(await refreshedAuthJson(home, AUTH), null);
    const refreshed = AUTH.replace("refresh", "rotated");
    await writeFile(home.authFile, refreshed);
    assert.equal(await refreshedAuthJson(home, AUTH), refreshed);
  } finally {
    await cleanup(home);
  }
});

test("configures OpenCode Go and the platform tools' MCP server", async () => {
  delete process.env.CODEX_AUTH_JSON;
  const tool: AgentTool = {
    name: "list_tasks",
    description: "List the task board",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      return { text: "none", isError: false };
    },
  };
  const home = await createCodexHome({
    provider: "opencode-go",
    model: "kimi-k3",
    instructions: "hi",
    contextWindow: 200000,
    builtinSubagents: true,
    tools: [tool],
  });
  try {
    const config = await readFile(home.configFile, "utf8");
    assert.match(config, /model_provider = "opencode-go"/);
    assert.doesNotMatch(config, /model_reasoning_summary/);
    assert.match(config, /\[model_providers\.opencode-go\]/);
    assert.match(config, /env_key = "OPENCODE_API_KEY"/);
    assert.match(config, /model_context_window = 200000/);
    assert.match(config, /model_auto_compact_token_limit = 160000/);
    assert.match(config, /agents\.enabled = true/);
    assert.match(config, /\[mcp_servers\.apex\]/);
    assert.match(config, /\[mcp_servers\.apex\.env\]/);
    assert.ok(home.bridge, "the bridge listens for the tool calls");
    const tools = JSON.parse(await readFile(home.bridge!.toolsFile, "utf8"));
    assert.equal(tools.tools[0].name, "list_tasks");
    assert.match(home.bridge!.url, /^http:\/\/127\.0\.0\.1:\d+\/.+\/call$/);
  } finally {
    await cleanup(home);
  }
});

test("refuses a ChatGPT sign-in that isn't JSON", async () => {
  process.env.CODEX_AUTH_JSON = "not json";
  await assert.rejects(
    createCodexHome({
      provider: "openai",
      model: "gpt-6.3-astra",
      instructions: "hi",
        builtinSubagents: false,
    }),
    /CODEX_AUTH_JSON isn't valid JSON/
  );
  delete process.env.CODEX_AUTH_JSON;
});

/** A home with one platform tool, so its config starts the MCP bridge. */
const homeWithTool = () =>
  createCodexHome({
    provider: "opencode-go",
    model: "kimi-k3",
    instructions: "hi",
    builtinSubagents: false,
    tools: [
      {
        name: "list_tasks",
        description: "List the task board",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => ({ text: "none", isError: false }),
      },
    ],
  });

test("under Electron, and only there, the MCP bridge is told to run as Node", async (t) => {
  let home = await homeWithTool();
  assert.doesNotMatch(await readFile(home.configFile, "utf8"), /ELECTRON_RUN_AS_NODE/);
  await cleanup(home);

  const versions = process.versions;
  Object.defineProperty(process, "versions", { ...versionsProperty, value: { ...versions, electron: "40.0.0" } });
  t.after(() => Object.defineProperty(process, "versions", { ...versionsProperty, value: versions }));
  home = await homeWithTool();
  const config = await readFile(home.configFile, "utf8");
  await cleanup(home);
  assert.match(config, /\[mcp_servers\.apex\.env\][^[]*^ELECTRON_RUN_AS_NODE = "1"$/m);
});
const versionsProperty = Object.getOwnPropertyDescriptor(process, "versions")!;

test("the Codex binary finds its own search tool, also one at APEX_CODEX_PATH", async (t) => {
  const vendor = await mkdtemp(path.join(tmpdir(), "apex-codex-vendor-"));
  t.after(async () => {
    delete process.env.APEX_CODEX_PATH;
    await rm(vendor, { recursive: true, force: true });
  });
  await mkdir(path.join(vendor, "codex-path"));
  const home = await homeWithTool();
  try {
    const bundled = path.join(path.dirname(codexBinary()), "..", "codex-path");
    assert.equal(codexEnv(home, "openai").PATH, [bundled, process.env.PATH].join(path.delimiter));
    process.env.APEX_CODEX_PATH = path.join(vendor, "bin", "codex");
    assert.equal(codexEnv(home, "openai").PATH, [path.join(vendor, "codex-path"), process.env.PATH].join(path.delimiter));
  } finally {
    await cleanup(home);
  }
});

test("a sign-in Codex refreshes during the run is given to be masked", async () => {
  const saved = { key: process.env.OPENAI_API_KEY, auth: process.env.CODEX_AUTH_JSON };
  delete process.env.OPENAI_API_KEY;
  process.env.CODEX_AUTH_JSON = AUTH;
  const home = await createCodexHome({ provider: "openai", model: "m", instructions: "hi", builtinSubagents: false });
  try {
    const masked: string[] = [];
    const check = watchAuth(home, (value) => void masked.push(value));
    check();
    const refreshed = AUTH.replace("refresh", "rotated-token");
    await writeFile(home.authFile, refreshed);
    check();
    check();
    assert.deepEqual(masked, [AUTH, refreshed]);
  } finally {
    await removeCodexHome(home);
    if (saved.key !== undefined) process.env.OPENAI_API_KEY = saved.key;
    if (saved.auth === undefined) delete process.env.CODEX_AUTH_JSON;
    else process.env.CODEX_AUTH_JSON = saved.auth;
  }
});
