// A deterministic runtime for integration tests. It reads a JSON script from
// the prompt and executes each step through the same AgentTool and AgentReply
// interfaces real runtimes use:
//
//   [{"tool": "spawn_subagents", "input": {...}}, {"reply": "Started."}]
//
// A `{"title": "..."}` step is what `complete()` answers when the session is
// titled from that prompt; without one, titling fails and the session keeps
// its placeholder.
//
// Its transcript is the one it resumed, then a line
// per prompt it was given: `{"resume": true}` replies with what it resumed
// (`RESUME {...}`), and `{"errorUnlessRetry": "..."}` fails a run unless
// it continues a stopped attempt.
//
// `{"waitForFile": "/path"}` waits until the file exists: a test that must do
// something during a run holds it there, instead of hoping a sleep is long enough.
//
// `{"shell": "command"}` runs a command in the working directory and replies with
// its output: what an agent would find there, without a real agent's tools.
// `{"environment": true}` replies with what the agent was told about it.
//
// What the user sends it while it works is read between two steps: a script's steps
// come next, and any other text is answered with `Read: ...`.
// `{"waitForMessage": true}` waits for one.
//
// `{"usage": {"costUsd": 0.5, "context": {"tokens": 1200}}}` reports what the run
// used so far (`RunStats`).
//
// Loaded only when APEX_ENABLE_SCRIPTED_RUNTIME=1, so it never appears in a
// normal run.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

import type {
  Agent,
  AgentContext,
  AgentOutcome,
  AgentRequest,
  CompletionRequest,
  SteeredText,
} from "@apex/agent";
import type { RuntimeModel } from "@apex/protocol/agents";
import type { RunStats } from "@apex/protocol/sessions";

type Step =
  | { reply: string }
  | { thinking: string }
  | { tool: string; input?: Record<string, unknown> }
  | { error: string }
  | { errorUnlessRetry: string }
  | { resume: true }
  | { sleep: number }
  | { waitForFile: string }
  | { waitForMessage: true }
  | { shell: string }
  | { environment: true }
  | { usage: RunStats }
  | { title: string };

export function createAgent(): Agent {
  return { confinements: ["sandbox", "workdir"], listModels, run: runTurn, complete };
}

/** The script's `title` step, from a titling prompt that wraps the script in `<message>`. */
async function complete(request: CompletionRequest): Promise<string> {
  const message = /<message>\s*([\s\S]*?)\s*<\/message>/.exec(request.prompt)?.[1] ?? request.prompt;
  const step = scriptOf(message)?.find((s) => "title" in s);
  if (!step || !("title" in step)) throw new Error("The script has no title step.");
  return step.title;
}

async function listModels(): Promise<RuntimeModel[]> {
  return [{ id: "scripted", name: "Scripted" }];
}

/** The prompts in a scripted transcript. */
async function transcriptPrompts(file: string | undefined): Promise<string[]> {
  if (!file) return [];
  const text = await readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { prompt: string }).prompt);
}

async function runTurn(request: AgentRequest, context: AgentContext): Promise<AgentOutcome> {
  const inbox: SteeredText[] = [];
  const stop = context.steering?.listen((message) => inbox.push(message));
  try {
    return await runScript(request, context, inbox);
  } finally {
    stop?.();
  }
}

async function runScript(
  request: AgentRequest,
  context: AgentContext,
  inbox: SteeredText[]
): Promise<AgentOutcome> {
  const resumed = await transcriptPrompts(request.resume?.transcript);
  if (context.transcript) {
    const lines = [...resumed, request.prompt].map((prompt) => `${JSON.stringify({ prompt })}\n`);
    await appendFile(context.transcript, lines.join(""));
  }
  const script = scriptOf(request.prompt);
  if (!script) {
    context.reply.beginText();
    context.reply.text("Scripted agent: no script found in the prompt.");
    context.reply.endBlock?.();
    return { status: "completed" };
  }

  const steps = [...script];
  /** What the user sent since the last step comes first. */
  const next = async (): Promise<Step | undefined> => {
    const sent = inbox.splice(0);
    const read: Step[] = [];
    for (const { id, text } of sent) {
      context.reply.userMessageRead?.(id);
      if (context.transcript) await appendFile(context.transcript, `${JSON.stringify({ prompt: text })}\n`);
      read.push(...(scriptOf(text) ?? [{ reply: `Read: ${text}` }]));
    }
    steps.unshift(...read);
    return steps.shift();
  };
  for (let step = await next(); step; step = await next()) {
    if (context.signal.aborted) return { status: "aborted" };
    if ("error" in step) return { status: "failed", error: step.error };
    if ("errorUnlessRetry" in step) {
      if (!request.resume?.retry) return { status: "failed", error: step.errorUnlessRetry };
      continue;
    }
    if ("resume" in step) {
      const resume = request.resume
        ? { covered: request.resume.covered, retry: request.resume.retry ?? null, prompts: resumed }
        : null;
      context.reply.beginText();
      context.reply.text(`RESUME ${JSON.stringify(resume)}`);
      context.reply.endBlock?.();
      continue;
    }
    if ("title" in step) continue;
    if ("usage" in step) {
      context.progress(step.usage);
      continue;
    }
    if ("sleep" in step) {
      await sleep(step.sleep, undefined, { signal: context.signal }).catch(() => {});
      if (context.signal.aborted) return { status: "aborted" };
      continue;
    }
    if ("waitForFile" in step) {
      while (!existsSync(step.waitForFile) && !context.signal.aborted) {
        await sleep(50, undefined, { signal: context.signal }).catch(() => {});
      }
      if (context.signal.aborted) return { status: "aborted" };
      continue;
    }
    if ("waitForMessage" in step) {
      while (!inbox.length && !context.signal.aborted) {
        await sleep(20, undefined, { signal: context.signal }).catch(() => {});
      }
      if (context.signal.aborted) return { status: "aborted" };
      continue;
    }
    if ("shell" in step || "environment" in step) {
      const output = "shell" in step ? await shell(step.shell, context) : request.environment;
      if (context.signal.aborted) return { status: "aborted" };
      context.reply.beginText();
      context.reply.text(output);
      context.reply.endBlock?.();
      continue;
    }
    if ("thinking" in step) {
      context.reply.beginThinking();
      context.reply.thinking(step.thinking);
      context.reply.endBlock?.();
      continue;
    }
    if ("reply" in step) {
      context.reply.beginText();
      context.reply.text(step.reply);
      context.reply.endBlock?.();
      continue;
    }

    const tool = request.tools.find((t) => t.name === step.tool);
    if (!tool) return { status: "failed", error: `The scripted agent has no tool "${step.tool}".` };
    const id = `scripted-${crypto.randomUUID()}`;
    const input = step.input ?? {};
    context.reply.tool({ id, name: tool.name, state: "input-available", input });
    context.reply.toolStarted?.(id);
    const result = await tool.execute(input, context.signal);
    if (context.signal.aborted) return { status: "aborted" };
    context.reply.toolResult(id, result.text, result.isError);
  }
  return { status: "completed" };
}

/** What the command printed, and its exit code when that isn't 0. */
function shell(command: string, { workdir, signal }: AgentContext): Promise<string> {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(command, { shell: true, cwd: workdir, signal, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.once("error", (err) => resolve(`${output}${err.message}`));
    child.once("close", (code) => resolve(code ? `${output}(exit code ${code})` : output.trimEnd()));
  });
}

/** `null` when the prompt isn't a script (e.g. a wake report). */
function scriptOf(prompt: string): Step[] | null {
  const candidates = [prompt.trim()];
  // Subagent prompts wrap their assignment in tags; the script is the body.
  const assignment = /<assignment\b[^>]*>([\s\S]*?)<\/assignment>/i.exec(prompt);
  if (assignment?.[1]) candidates.push(assignment[1].trim());
  // A task's brief carries the task's description.
  const task = /<task\b[^>]*>([\s\S]*?)<\/task>/i.exec(prompt);
  if (task?.[1]) candidates.push(task[1].trim());
  // A subagent's retry (retry_subagent) carries its manager's note.
  const note = /<note\b[^>]*>([\s\S]*?)<\/note>/i.exec(prompt);
  if (note?.[1]) candidates.push(note[1].trim());
  for (const candidate of candidates) {
    if (!candidate.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed as Step[];
    } catch {
      // Not a script; try the next candidate.
    }
  }
  return null;
}
