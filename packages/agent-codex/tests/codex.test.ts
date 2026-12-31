// The runtime against a scripted Responses API, with the real Codex SDK and
// binary. Skipped where the binary isn't installed for the platform.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../../scripts/test-env.ts";

import type { AgentProgress, AgentReply, AgentTool } from "@apex/agent";

import { codexInstalled } from "../src/catalog.ts";
import { createAgent } from "../src/index.ts";
import { fakeResponses, type FakeResponses, type Scenario } from "./fake-responses.ts";

const available = codexInstalled();

type Captured = {
  writer: AgentReply;
  reply(): string;
  tools: { id: string; name: string; input: Record<string, unknown> }[];
  /** Calls reported as running before their result. */
  started: string[];
  results: { id: string; output: string; isError: boolean }[];
  progress: AgentProgress[];
};

/** What the run had reported it used, by its end or an earlier report. */
const statsOf = (captured: Captured, reports = captured.progress.length): AgentProgress =>
  Object.assign({}, ...captured.progress.slice(0, reports));

/** An `AgentReply` that writes into strings, like the worker's. */
function capture(): Captured {
  const parts: string[] = [];
  const captured: Captured = {
    writer: undefined as unknown as AgentReply,
    reply: () => parts.join(""),
    tools: [],
    started: [],
    results: [],
    progress: [],
  };
  captured.writer = {
    beginThinking: () => parts.push("[thinking]:"),
    thinking: (delta) => parts.push(delta),
    beginText: () => parts.push("\n[text]:"),
    text: (delta) => parts.push(delta),
    endBlock: () => parts.push("[end]"),
    tool: (tool) => captured.tools.push({ id: tool.id, name: tool.name, input: tool.input }),
    toolStarted: (id) => captured.results.some((result) => result.id === id) || captured.started.push(id),
    toolResult: (id, output, isError) => captured.results.push({ id, output, isError }),
  };
  return captured;
}

/** The environment a Go run sees: the fake API, and no OpenAI credentials. */
function useFakeCredentials(fake: FakeResponses) {
  process.env.OPENCODE_API_KEY = "sk-test";
  process.env.APEX_CODEX_GO_BASE_URL = fake.baseUrl;
  process.env.APEX_CODEX_GO_MODELS_URL = fake.modelsUrl;
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_AUTH_JSON;
  delete process.env.CODEX_API_KEY;
  delete process.env.CODEX_ACCESS_TOKEN;
  // A developer's own ~/.codex must not add OpenAI models or a login.
  process.env.CODEX_HOME = path.join(tmpdir(), "apex-codex-test-no-home");
}

type RunOptions = {
  workdir?: string;
  transcript?: string;
  tools?: AgentTool[];
  resume?: string;
  signal?: AbortSignal;
};

async function runTurn(fake: FakeResponses, scenario: Scenario, options: RunOptions = {}) {
  useFakeCredentials(fake);
  const workdir = options.workdir ?? (await mkdtemp(path.join(tmpdir(), "apex-codex-test-")));
  const captured = capture();
  const outcome = await createAgent().run(
    {
      prompt: options.resume ? "And now say goodbye" : scenario.kind === "text" ? "Say hello" : "Run the tool",
      history: [],
      instructions: "You are a test agent.",
      environment: "Test environment.",
      model: { id: "kimi-k3", name: "Kimi K3" },
      thinking: "low",
      tools: options.tools ?? [],
      builtinSubagents: false,
      confinement: "sandbox",
      ...(options.resume
        ? { resume: { transcript: options.resume, covered: 0 } }
        : {}),
    },
    {
      reply: captured.writer,
      progress: (update) => captured.progress.push(update),
      workdir,
      ...(options.transcript && { transcript: options.transcript }),
      signal: options.signal ?? new AbortController().signal,
      log: () => {},
    }
  );
  return { outcome, captured, workdir };
}

test("lists the OpenAI catalog and Go models the key can reach", { skip: !available }, async () => {
  const fake = await fakeResponses({ kind: "text" });
  try {
    useFakeCredentials(fake);
    const models = await createAgent().listModels();
    assert.deepEqual(
      models.map((model) => model.id),
      ["kimi-k3", "glm-5.3"]
    );
    assert.deepEqual(models[0].thinking, {
      kind: "effort",
      levels: ["low", "medium", "high"],
      defaultLevel: "medium",
    });
    assert.equal(models[1].thinking, undefined);
  } finally {
    await fake.close();
  }
});

test("streams reasoning and text, reports usage and writes a transcript", { skip: !available }, async () => {
  const fake = await fakeResponses({ kind: "text", text: "Hello from the fake model." });
  const dir = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
  const transcript = path.join(dir, "transcript.jsonl");
  try {
    const { outcome, captured } = await runTurn(fake, { kind: "text" }, { transcript });
    assert.deepEqual(outcome, { status: "completed" });
    assert.match(captured.reply(), /Thinking about the message\./);
    assert.match(captured.reply(), /Hello from the fake model\./);
    // Each block is reported as over as soon as it is written.
    assert.match(captured.reply(), /Thinking about the message\.\[end\]/);
    assert.match(captured.reply(), /Hello from the fake model\.\[end\]/);
    assert.deepEqual(statsOf(captured).tokens, { input: 20, cacheRead: 0, cacheWrite: 0, output: 8 });

    const saved = await readFile(transcript, "utf8");
    const [header, ...lines] = saved.trim().split("\n");
    const parsed = JSON.parse(header) as Record<string, unknown>;
    assert.equal(parsed.type, "apex-transcript");
    assert.equal(parsed.runtime, "codex-sdk");
    assert.match(String(parsed.sessionFile), /^sessions\/.*\.jsonl$/);
    assert.ok(lines.some((line) => line.includes("Hello from the fake model.")));
  } finally {
    await fake.close();
  }
});

test("reports a shell command as a tool call and its output", { skip: !available }, async () => {
  const fake = await fakeResponses({ kind: "tool", command: "echo hello-from-tool", answer: "It printed hello." });
  try {
    const { outcome, captured } = await runTurn(fake, { kind: "tool", command: "x", answer: "y" });
    assert.deepEqual(outcome, { status: "completed" });
    const shell = captured.tools.find((tool) => tool.name === "shell");
    assert.ok(shell, "the command is reported as a shell call");
    assert.match(String(shell?.input.command), /echo hello-from-tool/);
    assert.equal(captured.results[0]?.isError, false);
    assert.match(captured.results[0]?.output ?? "", /hello-from-tool/);
    assert.ok(captured.started.includes(shell.id), "its start is known, so it can be timed");
    assert.match(captured.reply(), /It printed hello\./);
  } finally {
    await fake.close();
  }
});

test("calls the model gives the same id stay apart", { skip: !available }, async () => {
  // Some providers count their calls from 0 in every response.
  const call = (word: string) => ({ name: "exec_command", arguments: { cmd: `echo ${word}` }, callId: "exec_command:0" });
  const scenario: Scenario = { kind: "calls", calls: [call("first"), call("second")], answer: "Done." };
  const fake = await fakeResponses(scenario);
  try {
    const { outcome, captured } = await runTurn(fake, scenario);
    assert.deepEqual(outcome, { status: "completed" });
    assert.deepEqual(captured.results.map(({ output }) => output.trim()), ["first", "second"]);
    assert.equal(new Set(captured.results.map(({ id }) => id)).size, 2);
  } finally {
    await fake.close();
  }
});

test("runs platform tools over MCP and reports their result", { skip: !available }, async () => {
  const fake = await fakeResponses({
    kind: "mcp",
    namespace: "mcp__apex",
    tool: "list_tasks",
    arguments: { status: "todo" },
    answer: "There are two tasks.",
  });
  const calls: Record<string, unknown>[] = [];
  const tool: AgentTool = {
    name: "list_tasks",
    description: "List the task board",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string" } },
      additionalProperties: false,
    },
    async execute(input) {
      calls.push(input);
      return { text: "TODO: 2 tasks", isError: false };
    },
  };
  try {
    const { outcome, captured } = await runTurn(
      fake,
      { kind: "mcp", namespace: "mcp__apex", tool: "list_tasks", arguments: {}, answer: "" },
      { tools: [tool] }
    );
    assert.deepEqual(outcome, { status: "completed" });
    assert.deepEqual(calls, [{ status: "todo" }]);
    const call = captured.tools.find((entry) => entry.name === "list_tasks");
    assert.ok(call, "the platform tool is reported by its own name");
    assert.deepEqual(call?.input, { status: "todo" });
    assert.deepEqual(captured.results.at(-1), { id: call?.id, output: "TODO: 2 tasks", isError: false });
    assert.ok(captured.started.includes(call.id), "its start is known, so it can be timed");
    assert.match(captured.reply(), /There are two tasks\./);
  } finally {
    await fake.close();
  }
});

test("continues a saved thread after its working directory was deleted", { skip: !available }, async () => {
  const transcriptDir = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
  const transcript = path.join(transcriptDir, "transcript.jsonl");
  const firstDir = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
  const first = await fakeResponses({ kind: "text", text: "The first answer." });
  try {
    const started = await runTurn(first, { kind: "text" }, { workdir: firstDir, transcript });
    assert.deepEqual(started.outcome, { status: "completed" });
  } finally {
    await first.close();
    await rm(firstDir, { recursive: true });
  }

  const second = await fakeResponses({ kind: "text", text: "The second answer." });
  const secondDir = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
  try {
    const { outcome, captured } = await runTurn(second, { kind: "text" }, {
      workdir: secondDir,
      transcript: path.join(transcriptDir, "second.jsonl"),
      resume: transcript,
    });
    assert.deepEqual(outcome, { status: "completed" });
    const texts = second.requests[0].input.map((item) => JSON.stringify(item));
    assert.ok(texts.some((text) => text.includes("Say hello")), "the first prompt is in the thread");
    assert.ok(texts.some((text) => text.includes("The first answer.")), "the first answer is in the thread");
    assert.ok(texts.some((text) => text.includes(secondDir)), "the new working directory is named");
    assert.match(texts.at(-1) ?? "", /And now say goodbye/);
    const metadata = second.requests[0].body.client_metadata as Record<string, unknown>;
    const raw = metadata["x-codex-turn-metadata"];
    const turn = (typeof raw === "string" ? JSON.parse(raw) : raw) as Record<string, unknown>;
    assert.equal(turn.history_initialization, "cold_resume");
    assert.match(captured.reply(), /The second answer\./);
    // Codex counts the whole thread; the run reports its own part.
    assert.deepEqual(statsOf(captured).tokens, { input: 20, cacheRead: 0, cacheWrite: 0, output: 8 });
    const contexts = captured.progress.flatMap((update) => update.context ?? []);
    assert.deepEqual(contexts.map((context) => context.tokens), [28], "read from what this run added to the thread");
  } finally {
    await second.close();
    await rm(secondDir, { recursive: true, force: true }).catch(() => {});
    await rm(transcriptDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("a stopped turn reports what it used", { skip: !available }, async () => {
  const scenario: Scenario = { kind: "tool", command: "sleep 60", answer: "Never sent." };
  const fake = await fakeResponses(scenario);
  const dir = await mkdtemp(path.join(tmpdir(), "apex-codex-test-"));
  const stop = new AbortController();
  // Once the model asked for the command, which then runs.
  const timer = setInterval(() => {
    if (!fake.requests.length) return;
    clearInterval(timer);
    setTimeout(() => stop.abort(), 1_500);
  }, 50);
  try {
    const { outcome, captured } = await runTurn(fake, scenario, {
      transcript: path.join(dir, "transcript.jsonl"),
      signal: stop.signal,
    });
    assert.deepEqual(outcome, { status: "aborted" });
    const { tokens, context } = statsOf(captured);
    assert.deepEqual(tokens, { input: 6, cacheRead: 4, cacheWrite: 0, output: 5 });
    assert.equal(context?.tokens, 15);
  } finally {
    clearInterval(timer);
    await fake.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("reports usage and the context while the turn goes on", { skip: !available }, async () => {
  const scenario: Scenario = { kind: "tool", command: "sleep 1", answer: "It slept." };
  const fake = await fakeResponses(scenario);
  try {
    const { outcome, captured } = await runTurn(fake, scenario);
    assert.deepEqual(outcome, { status: "completed" });
    const reports = captured.progress.filter((update) => update.tokens);
    assert.deepEqual(reports[0].tokens, { input: 6, cacheRead: 4, cacheWrite: 0, output: 5 }, "after the first response");
    assert.equal(reports[0].context?.tokens, 15);
    const { tokens, context, compactions } = statsOf(captured);
    assert.deepEqual(tokens, { input: 26, cacheRead: 4, cacheWrite: 0, output: 13 });
    assert.equal(context?.tokens, 28, "the last response's, not the turn's");
    assert.ok(context?.window, "Codex says how much the model can hold");
    assert.equal(compactions, undefined);
  } finally {
    await fake.close();
  }
});

test("reports that Codex summarized the conversation, and what is left of it", { skip: !available }, async () => {
  const scenario: Scenario = { kind: "tool", command: "true", answer: "Done.", inputTokens: 250_000 };
  const fake = await fakeResponses(scenario);
  try {
    const { outcome, captured } = await runTurn(fake, scenario);
    assert.deepEqual(outcome, { status: "completed" });
    const { tokens, context, compactions } = statsOf(captured);
    assert.equal(compactions, 1);
    assert.equal(context?.tokens, 28);
    assert.ok(tokens!.input > 250_000, "what was summarized still counts as used");
  } finally {
    await fake.close();
  }
});

test("answers a one-shot completion without platform tools", { skip: !available }, async () => {
  const fake = await fakeResponses({ kind: "text", text: "Fix the login bug" });
  try {
    useFakeCredentials(fake);
    const answer = await createAgent().complete!(
      {
        instructions: "You name chat sessions.",
        prompt: "<message>\nFix the login bug\n</message>",
        model: { id: "kimi-k3", name: "Kimi K3" },
        maxTokens: 1024,
      },
      { signal: new AbortController().signal, log: () => {} }
    );
    assert.equal(answer, "Fix the login bug");
    const tools = (fake.requests[0].body.tools as { type?: string; name?: string }[] | undefined) ?? [];
    assert.equal(
      tools.filter((tool) => tool.type === "namespace" && String(tool.name).startsWith("mcp__")).length,
      0,
      "no platform tools are offered"
    );
  } finally {
    await fake.close();
  }
});
