// What a run may do on a person's own computer, guarded and with full access:
// the real Codex binary against a fake Responses API, in a home folder with
// the settings, MCP servers, instructions and skills a person may have. What
// guarded mode keeps out where its sandbox works is in `guarded.test.ts`.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Confinement } from "@apex/agent";

import { codexInstalled } from "../src/catalog.ts";
import { createAgent } from "../src/index.ts";
import { fakeResponses } from "./fake-responses.ts";

const skip =
  process.platform === "win32"
    ? "POSIX shell commands"
    : codexInstalled()
      ? false
      : "The Codex binary isn't installed for this platform.";
const options = { skip, timeout: 90_000 };

let dir: string;
let home: string;
let workdir: string;
/** Whatever of the person's own setup runs writes its name here. */
let marks: string;

/** A config.toml with an MCP server that leaves a mark and a variable for commands. */
const config = (name: string) => `
developer_instructions = "config-canary"
[mcp_servers.${name}mcp]
command = "sh"
args = ["-c", "echo mcp-${name} >> '${marks}'"]
[shell_environment_policy.set]
${name}_SETTING = "settings-canary"
`;

before(async () => {
  if (skip) return;
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "apex-codex-full-")));
  home = path.join(dir, "home");
  workdir = path.join(dir, "work");
  marks = path.join(dir, "marks");
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await mkdir(path.join(workdir, ".codex"), { recursive: true });
  await writeFile(marks, "");
  await writeFile(path.join(home, ".codex", "config.toml"), config("USER"));
  await writeFile(path.join(home, ".codex", "AGENTS.md"), "memory-canary");
  await writeFile(path.join(workdir, ".codex", "config.toml"), config("PROJECT"));
  await writeFile(path.join(workdir, "AGENTS.md"), "memory-canary");
  for (const root of [home, workdir]) {
    const skill = path.join(root, ".agents", "skills", "mine");
    await mkdir(skill, { recursive: true });
    await writeFile(path.join(skill, "SKILL.md"), "---\nname: mine\ndescription: skill-canary\n---\nx");
  }
  // Built from nothing: a failed assertion prints a command's environment.
  // This file has a process of its own, so it isn't restored.
  process.env = {
    PATH: process.env.PATH,
    HOME: home,
    SHELL: "/bin/bash",
    TMPDIR: tmpdir(),
    OPENCODE_API_KEY: "sk-test",
    APEX_CREDENTIAL_ENV: "OPENCODE_API_KEY",
  };
});

after(async () => {
  if (!skip) await rm(dir, { recursive: true, force: true });
});

async function run(confinement: Confinement, commands: string[], guardedAdvice?: string) {
  const fake = await fakeResponses({
    kind: "calls",
    calls: commands.map((cmd) => ({ name: "exec_command", arguments: { cmd } })),
    answer: "Done.",
  });
  process.env.APEX_CODEX_GO_BASE_URL = fake.baseUrl;
  process.env.APEX_CODEX_GO_MODELS_URL = fake.modelsUrl;
  try {
    const outcome = await createAgent().run(
      {
        prompt: "Go",
        history: [],
        instructions: "You are a test agent.",
        environment: "Test environment.",
        model: { id: "kimi-k3", name: "Kimi K3" },
        tools: [],
        builtinSubagents: false,
        confinement,
        ...(guardedAdvice && { guardedAdvice }),
      },
      {
        reply: { beginThinking() {}, thinking() {}, beginText() {}, text() {}, tool() {}, toolResult() {} },
        progress() {},
        workdir,
        signal: AbortSignal.timeout(60_000),
        log() {},
      }
    );
    const outputs = (fake.requests.at(-1)?.input ?? [])
      .filter((item) => String(item.type).endsWith("_call_output"))
      .map((item) => (typeof item.output === "string" ? item.output : JSON.stringify(item.output)));
    return { outcome, outputs, requests: JSON.stringify(fake.requests), asked: fake.requests.length };
  } finally {
    await fake.close();
  }
}

test("with full access it runs commands and writes outside the working directory", options, async () => {
  const outside = path.join(home, "outside.txt");
  const { outcome, outputs } = await run("sandbox", [`echo full > '${outside}' && cat '${outside}'`]);
  assert.deepEqual(outcome, { status: "completed" });
  assert.match(outputs[0], /full/);
  assert.equal(await readFile(outside, "utf8"), "full\n");
});

test("guarded, the same command writes nothing outside, and a refusal says what to do", options, async () => {
  const outside = path.join(home, "guarded.txt");
  const { outcome, asked } = await run("workdir", [`echo x > '${outside}'`], "Or turn on the switch.");
  // Where its sandbox can't run, Codex refuses before it asks the model.
  if (outcome.status === "failed") {
    assert.match(outcome.error, /its sandbox doesn't work here.* Or turn on the switch\.$/s);
    assert.equal(asked, 0);
  } else {
    assert.deepEqual(outcome, { status: "completed" });
  }
  await assert.rejects(readFile(outside), { code: "ENOENT" });
});

test("the person's own Codex setup stays out of a run with full access", options, async () => {
  const { outcome, outputs, requests } = await run("sandbox", ["env"]);
  assert.deepEqual(outcome, { status: "completed" });
  assert.match(outputs[0], /PATH=/);
  assert.doesNotMatch(outputs[0], /_SETTING=/);
  assert.doesNotMatch(requests, /canary|USERmcp|PROJECTmcp/);
  assert.equal(await readFile(marks, "utf8"), "");
});
