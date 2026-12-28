// Continuing a session across runs: a run writes its
// Pi session to the transcript, the next run of the session continues it in a
// new working directory. The model requests are scripted; the sessions, the
// tools and the transcript files are the real ones.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { AgentContext, AgentProgress, AgentRequest, AgentResume } from "@apex/agent";
import { RESUMED_NOTE } from "@apex/agent/history";
import type { ChatMessage } from "@apex/protocol/sessions";

import "./offline.ts";
import { createAgent } from "../src/index.ts";

type Scripted = ({ text: string } | { toolCall: string; arguments: Record<string, string> }) & {
  /** Read from the model's cache, on top of the 10 new tokens. */
  cached?: number;
};

let dir: string;
const saved = { ...process.env };
const originalStream = ModelRuntime.prototype.streamSimple;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "apex-pi-resume-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.OPENCODE_API_KEY = "sk-go";
});

afterEach(async () => {
  ModelRuntime.prototype.streamSimple = originalStream;
  process.env = { ...saved };
  await rm(dir, { recursive: true, force: true });
});

/** Answers the model requests in order and records what each one sent. */
function scriptModel(responses: Scripted[]) {
  const sent: Context[] = [];
  ModelRuntime.prototype.streamSimple = function (model, context) {
    sent.push(structuredClone(context));
    const next = responses[Math.min(sent.length - 1, responses.length - 1)];
    const stream = new AssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content:
        "text" in next
          ? [{ type: "text", text: next.text }]
          : [{ type: "toolCall", id: `call_${sent.length}`, name: next.toolCall, arguments: next.arguments }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 10,
        output: 5,
        cacheRead: next.cached ?? 0,
        cacheWrite: 0,
        totalTokens: 15 + (next.cached ?? 0),
        cost: { input: 0.25, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.5 },
      },
      stopReason: "text" in next ? "stop" : "toolUse",
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason as "stop", message });
    stream.end(message);
    return stream;
  } as typeof originalStream;
  return sent;
}

const message = (id: string, role: ChatMessage["role"], text: string): ChatMessage => ({
  id,
  role,
  versions: [text],
});

async function run(opts: {
  prompt: string;
  history: ChatMessage[];
  workdir: string;
  transcript?: string;
  resume?: AgentResume;
}) {
  const request: AgentRequest = {
    prompt: opts.prompt,
    history: opts.history,
    instructions: "test",
    environment: "",
    model: { id: "glm-5.3", name: "GLM-5.3" },
    tools: [],
    builtinSubagents: false,
    confinement: "sandbox",
    ...(opts.resume && { resume: opts.resume }),
  };
  let text = "";
  const logs: string[] = [];
  let usage: AgentProgress = {};
  const contexts: number[] = [];
  const context: AgentContext = {
    reply: {
      beginThinking() {},
      thinking() {},
      beginText() {},
      text(delta) {
        text += delta;
      },
      tool() {},
      toolResult() {},
    },
    progress(update) {
      const { tokens, costUsd, context, compactions } = update;
      usage = {
        ...usage,
        ...(tokens && { tokens }),
        ...(costUsd !== undefined && { costUsd }),
        ...(context && { context }),
        ...(compactions && { compactions }),
      };
      if (context) contexts.push(context.tokens);
    },
    workdir: opts.workdir,
    ...(opts.transcript && { transcript: opts.transcript }),
    signal: new AbortController().signal,
    log: (...args) => logs.push(args.join(" ")),
  };
  const outcome = await createAgent().run(request, context);
  return { outcome, text, logs, usage, contexts };
}

/** What the model was sent, without the system prompt Pi sends as a message. */
const conversation = (context: Context) => context.messages.filter((m) => (m.role as string) !== "system");

/** The text of a message the model was sent. */
const textOf = (m: Context["messages"][number]) =>
  typeof m.content === "string"
    ? m.content
    : m.content.map((part) => ("text" in part ? part.text : "")).join("");

test("the next run continues after the first working directory was deleted", async () => {
  const first = path.join(dir, "run-1", "work");
  const second = path.join(dir, "run-2", "work");
  await mkdir(first, { recursive: true });
  await mkdir(second, { recursive: true });
  await writeFile(path.join(first, "note.txt"), "a note\n");
  const sent = scriptModel([
    { toolCall: "read", arguments: { path: path.join(first, "note.txt") } },
    { text: "It says: a note.", cached: 40 },
    { text: "Still: a note." },
  ]);

  const transcript1 = path.join(dir, "t1.jsonl");
  const one = await run({
    prompt: "What does the note say?",
    history: [message("u1", "user", "What does the note say?")],
    workdir: first,
    transcript: transcript1,
  });
  assert.deepEqual(one.outcome, { status: "completed" });
  assert.equal(sent.length, 2);
  assert.deepEqual(one.usage.tokens, { input: 20, cacheRead: 40, cacheWrite: 0, output: 10 });
  assert.equal(one.usage.costUsd, 1);
  // The last request's: it sent all of the conversation again.
  assert.equal(one.usage.context?.tokens, 55);
  assert.ok(one.usage.context?.window);
  const saved1 = await readFile(transcript1, "utf8");
  assert.ok(saved1.includes(first), "the transcript holds the first run's paths");

  await rm(first, { recursive: true });
  const transcript2 = path.join(dir, "t2.jsonl");
  const two = await run({
    prompt: "And now?",
    history: [
      message("u1", "user", "What does the note say?"),
      message("a1", "assistant", one.text),
      message("u2", "user", "And now?"),
    ],
    workdir: second,
    transcript: transcript2,
    resume: { transcript: transcript1, covered: 2 },
  });
  assert.deepEqual(two.outcome, { status: "completed" });
  assert.equal(two.text, "Still: a note.");
  assert.equal(sent.length, 3, "one request: nothing was explored again");
  assert.deepEqual(
    two.usage.tokens,
    { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 },
    "only this run's, not the session's"
  );
  assert.equal(two.usage.costUsd, 0.5);

  // The model got the first run as it happened (prompt, tool call, result,
  // answer), in the new directory, then only the new message.
  const messages = conversation(sent[2]);
  assert.deepEqual(
    messages.map((m) => m.role),
    ["user", "assistant", "toolResult", "assistant", "user"]
  );
  assert.equal(textOf(messages[0]), "What does the note say?");
  const call = (messages[1].content as { type: string; arguments?: { path?: string } }[]).find(
    (part) => part.type === "toolCall"
  );
  assert.equal(call?.arguments?.path, path.join(second, "note.txt"));
  assert.equal(textOf(messages[2]), "a note\n");
  assert.equal(textOf(messages[4]), `${RESUMED_NOTE}\n\nAnd now?`);
  assert.ok(!JSON.stringify(messages).includes(first), "no path of the old directory is left");

  // The second transcript is the first one, moved, and the second run after it.
  const saved2 = await readFile(transcript2, "utf8");
  assert.ok(saved2.startsWith(saved1.replaceAll(first, second).split("\n")[0]));
  assert.ok(saved2.includes("Still: a note."));
  assert.ok(saved2.includes("What does the note say?"));
});

test("reports that Pi summarized the conversation, and what is left of it", async () => {
  const workdir = path.join(dir, "work");
  await mkdir(workdir);
  // Pi keeps the last 20,000 tokens as they are, so there has to be more to summarize.
  await writeFile(path.join(workdir, "note.txt"), `${"a note ".repeat(20)}\n`.repeat(2_000));
  const read = { toolCall: "read", arguments: { path: path.join(workdir, "note.txt") } };
  scriptModel([read, read, { ...read, cached: 5_000_000 }, { text: "Summarized." }]);
  const { outcome, usage, contexts } = await run({
    prompt: "What does the note say?",
    history: [message("u1", "user", "What does the note say?")],
    workdir,
  });
  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(usage.compactions, 1);
  assert.ok(contexts.includes(5_000_015), contexts.join());
  assert.ok(usage.context!.tokens < 100_000, contexts.join());
});

test("a retry continues the stopped attempt", async () => {
  const work = path.join(dir, "work");
  await mkdir(work);
  const sent = scriptModel([{ text: "Started." }, { text: "Finished." }]);
  const transcript1 = path.join(dir, "t1.jsonl");
  await run({ prompt: "Do it", history: [message("u1", "user", "Do it")], workdir: work, transcript: transcript1 });

  const two = await run({
    prompt: "Do it",
    history: [message("u1", "user", "Do it")],
    workdir: work,
    resume: { transcript: transcript1, covered: 1, retry: { error: "Rate limited." } },
  });
  assert.deepEqual(two.outcome, { status: "completed" });
  const messages = conversation(sent[1]);
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.match(textOf(messages[2]), /^\[ApexBuild: Your previous attempt at the last message stopped before you finished \(Rate limited\)/);
});

test("a transcript that isn't a Pi session starts a new one with the text history", async () => {
  const work = path.join(dir, "work");
  await mkdir(work);
  const sent = scriptModel([{ text: "Fresh." }]);
  const bad = path.join(dir, "bad.jsonl");
  await writeFile(bad, '{"type":"apex-transcript","runtime":"claude-agent-sdk"}\n');
  const result = await run({
    prompt: "Again",
    history: [message("u1", "user", "Before"), message("a1", "assistant", "Answer"), message("u2", "user", "Again")],
    workdir: work,
    transcript: path.join(dir, "out.jsonl"),
    resume: { transcript: bad, covered: 2 },
  });
  assert.deepEqual(result.outcome, { status: "completed" });
  assert.ok(result.logs.some((line) => line.includes("Can't continue the saved session")));
  assert.equal(conversation(sent[0]).length, 1);
  assert.match(textOf(conversation(sent[0])[0]), /^<conversation_history>\n<user>\nBefore\n<\/user>/);
});
