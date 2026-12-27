// A runner for measuring the server when the machine can't hold 40 real ones:
// the real runner's client, event batches and heartbeats, without the agent
// runtimes, git and transcripts.
import "./stamp.ts";

import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

import { Backend, EventReporter } from "../../../../packages/runner/src/backend.ts";

type Step = { reply?: string; sleep?: number; tool?: string };

const backend = new Backend(
  process.env.APEX_BACKEND_URL!,
  process.env.APEX_RUN_ID!,
  (await text(process.stdin)).trim(),
);
const job = await backend.getJob();
if (job && "assignment" in job) {
  const { signal } = new AbortController();
  const reporter = new EventReporter(backend, { onResponse: () => {}, onClosed: () => {} });
  const messageId = `msg-${crypto.randomUUID()}`;
  reporter.send({ type: "run-started" });
  reporter.send({ type: "message-start", messageId });
  for (const step of JSON.parse(job.assignment.prompt) as Step[]) {
    if (step.sleep) await sleep(step.sleep);
    if (step.reply) reporter.send({ type: "text-delta", messageId, delta: step.reply });
    if (step.tool) {
      const tool = { id: `tool-${crypto.randomUUID()}`, name: step.tool, input: {} };
      reporter.send({ type: "tool-updated", messageId, tool: { ...tool, state: "input-available" } });
      const result = await backend.callTool(step.tool, { callId: crypto.randomUUID(), input: {} }, signal);
      const state = result.isError ? "output-error" : "output-available";
      reporter.send({ type: "tool-updated", messageId, tool: { ...tool, state, output: result.content } });
    }
  }
  reporter.send({ type: "message-finish", messageId });
  reporter.send({ type: "run-finished", status: "completed" });
  await reporter.drain();
  reporter.stop();
}
