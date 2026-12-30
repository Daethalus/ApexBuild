// A worker and its runners for the run loop's tests, over HTTP like the real
// ones: it claims runs, reports heartbeats and exits, and each run's runner
// fetches its job, posts events in batches, listens for commands, calls the
// platform tools and saves the transcript.
//
// Instead of a model, the runner plays the JSON script in the prompt:
//
//   [{"tool": "spawn_subagents", "input": {…}}, {"reply": "Started."}]
//
// Steps: `reply`, `thinking`, `tool` + `input`, `sleep` (ms), `error`,
// `errorUnlessRetry`, `title` (the session's title), `usage` (what the run used
// so far, as `RunStats`) and `resume: true`, which replies with what the run
// resumed. `send_file` works on the session's files.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { cleanups, dataDir } from "./env.ts";

const MODELS = [{ id: "scripted", name: "Scripted", models: [{ id: "scripted", name: "Scripted" }] }];

/** The script in a prompt; `null` when there is none (e.g. a wake report). */
function scriptOf(prompt) {
  const tagged = ["assignment", "task", "note"].map(
    (tag) => new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(prompt)?.[1]
  );
  for (const candidate of [prompt, ...tagged]) {
    if (!candidate?.trim().startsWith("[")) continue;
    try {
      const parsed = JSON.parse(candidate.trim());
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Not a script; try the next candidate.
    }
  }
  return null;
}

/** Plays one run (or model check) to its end. */
class Runner {
  constructor(baseUrl, run) {
    this.base = `${baseUrl}/api/runner/runs/${encodeURIComponent(run.runId)}`;
    this.token = run.token;
    this.stop = new AbortController();
    this.queue = [];
    this.seq = 0;
    this.closed = false;
    this.cancelled = false;
  }

  async request(method, path, body, headers = {}) {
    const raw = body instanceof Uint8Array;
    return fetch(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined && !raw && { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body !== undefined && { body: raw ? body : JSON.stringify(body) }),
    });
  }

  emit(event) {
    this.queue.push({ seq: ++this.seq, ...event });
    return this.flush();
  }

  /** One batch at a time, in order. An empty one is a heartbeat. */
  flush(force = false) {
    return (this.posting = (this.posting ?? Promise.resolve()).then(async () => {
      if (this.closed || (!this.queue.length && !force)) return;
      const events = this.queue.splice(0);
      const response = await this.request("POST", "/events", { events });
      if (response.status === 404 || response.status === 410) {
        this.closed = true;
        this.stop.abort();
        return;
      }
      const text = await response.text();
      if (!response.ok) throw new Error(`Events were refused: HTTP ${response.status} ${text}`);
      if (JSON.parse(text).cancelRequested) this.cancel();
    }));
  }

  cancel() {
    this.cancelled = true;
    this.stop.abort();
  }

  async listen() {
    try {
      const response = await this.request("GET", "/commands", undefined, { Accept: "text/event-stream" });
      let buffer = "";
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        if (buffer.includes('"cancel"')) this.cancel();
        if (this.done) return;
      }
    } catch {
      // The events' answers say so too.
    }
  }

  async play() {
    const response = await this.request("GET", "");
    if (!response.ok) return;
    const job = await response.json();
    if (job.discovery) {
      await this.request("POST", "/runtimes", { runtimes: MODELS });
      return;
    }
    this.job = job.assignment;
    void this.listen();
    const beat = setInterval(() => void this.flush(true).catch(() => {}), 1_000);
    try {
      await this.emit({ type: "run-started" });
      const outcome = await this.runScript();
      if (this.closed) return;
      if (this.messageId) await this.emit({ type: "message-finish", messageId: this.messageId });
      if (this.messageId) {
        const lines = [...this.resumed, this.job.prompt].map((prompt) => `${JSON.stringify({ prompt })}\n`).join("");
        const runtime = this.job.agent.runtimes[0].id;
        await this.request("PUT", `/transcript?runtime=${runtime}`, gzipSync(lines), {
          "Content-Type": "application/gzip",
        });
      }
      if (this.cancelled) await this.emit({ type: "run-finished", status: "cancelled" });
      else await this.emit({ type: "run-finished", ...outcome });
    } finally {
      this.done = true;
      clearInterval(beat);
    }
  }

  async write(event) {
    if (this.stop.signal.aborted) return;
    if (!this.messageId) {
      this.messageId = `msg-${randomUUID()}`;
      await this.emit({ type: "message-start", messageId: this.messageId });
    }
    await this.emit({ ...event, messageId: this.messageId });
  }

  async text(text) {
    await this.write({ type: "text-delta", delta: this.hasText ? `\n\n${text}` : text });
    this.hasText = true;
  }

  async runScript() {
    const { job } = this;
    this.resumed = [];
    if (job.resume) {
      const saved = await this.request("GET", "/transcript");
      const lines = gunzipSync(Buffer.from(await saved.arrayBuffer())).toString("utf8");
      this.resumed = lines.split("\n").filter(Boolean).map((line) => JSON.parse(line).prompt);
    }
    let usage = {};
    const agent = (status, step) => ({
      type: "agent-updated",
      agent: {
        manager: {
          name: job.agent.name,
          model: job.agent.runtimes[0].model.name,
          runtime: job.agent.runtimes[0].name,
          status,
          step,
          stats: usage,
        },
      },
    });
    await this.emit(agent("running", "Starting the agent"));
    const script = scriptOf(job.prompt);
    const title = job.generateTitle && script?.find((step) => step.title)?.title;
    if (title) await this.emit({ type: "session-title", title });
    if (!script) {
      // Long enough for a test that polls to see the run.
      await sleep(400, undefined, { signal: this.stop.signal }).catch(() => {});
      await this.text("Scripted agent: no script found in the prompt.");
    }
    for (const step of script ?? []) {
      if (this.stop.signal.aborted) return { status: "cancelled" };
      const error = step.error ?? (job.resume?.retry ? undefined : step.errorUnlessRetry);
      if (error) {
        await this.emit(agent("failed", "Run failed"));
        return { status: "failed", error };
      }
      if (step.sleep) await sleep(step.sleep, undefined, { signal: this.stop.signal }).catch(() => {});
      if (step.usage) {
        usage = step.usage;
        await this.emit(agent("running", "Working"));
      }
      if (step.thinking) await this.write({ type: "reasoning-delta", delta: step.thinking });
      if (step.reply) await this.text(step.reply);
      if (step.resume) {
        const { covered, retry = null } = job.resume ?? {};
        await this.text(`RESUME ${JSON.stringify(job.resume ? { covered, retry, prompts: this.resumed } : null)}`);
      }
      if (step.tool && step.tool !== "send_file" && !job.tools?.some((tool) => tool.name === step.tool)) {
        await this.emit(agent("failed", "Run failed"));
        return { status: "failed", error: `The scripted agent has no tool "${step.tool}".` };
      }
      if (step.tool) {
        const tool = { id: `scripted-${randomUUID()}`, name: step.tool, input: step.input ?? {} };
        await this.write({ type: "tool-updated", tool: { ...tool, state: "input-available" } });
        const since = Date.now();
        const result = await this.tool(step.tool, tool.input);
        const durationMs = Date.now() - since;
        if (this.stop.signal.aborted) return { status: "cancelled" };
        const output = result.content.slice(0, 4_000);
        await this.write({
          type: "tool-updated",
          tool: result.isError
            ? { ...tool, state: "output-error", errorText: output, durationMs }
            : { ...tool, state: "output-available", output, durationMs },
        });
      }
    }
    await this.emit(agent("completed", "Reply delivered"));
    return { status: "completed" };
  }

  async tool(name, input) {
    if (name === "send_file") return this.sendFile(input);
    const response = await this.request("POST", `/tools/${encodeURIComponent(name)}`, { callId: randomUUID(), input });
    if (!response.ok) return { content: await response.text(), isError: true };
    return response.json();
  }

  /** Sends one of the session's files back: what a runner restored to `attachments/`. */
  async sendFile({ path }) {
    const file = (this.job.files ?? []).find((item) => item.path === path);
    if (!file) return { content: `There is no file at ${path}.`, isError: true };
    const content = await this.request("GET", `/files/${file.id}`);
    const name = path.split("/").at(-1);
    const uploaded = await this.request(
      "POST",
      `/files?name=${encodeURIComponent(name)}`,
      new Uint8Array(await content.arrayBuffer()),
      { "Content-Type": "text/plain" }
    );
    if (!uploaded.ok) return { content: await uploaded.text(), isError: true };
    const { file: sent } = await uploaded.json();
    await this.write({ type: "file-attached", fileId: sent.id });
    return { content: `Sent "${sent.name}".`, isError: false };
  }
}

/** The real worker, whose runner processes play the same scripts. Slower. */
function startRealWorker({ baseUrl, workerToken, slots }) {
  const errors = [];
  const worker = (async () => {
    const { startWorker } = await import("@apex/worker");
    const { patchWorkerSettings } = await import("../../src/server/worker-settings-store.ts");
    await patchWorkerSettings("local", { runtime: "local", slots });
    return startWorker({
      backendUrl: baseUrl,
      token: workerToken,
      sandboxRoot: path.join(dataDir, "sandboxes"),
      runnerEntry: fileURLToPath(import.meta.resolve("@apex/runner")),
      denyRead: [dataDir],
      apexImage: null,
      release: null,
      log: (...args) => process.env.TEST_WORKER_LOG && console.log("[worker]", ...args),
      onFatal: (err) => errors.push(err),
    });
  })();
  const stop = async () => (await worker).stop();
  cleanups.unshift(stop);
  return { workerId: "local", errors, stop };
}

/**
 * Starts a worker with `slots` slots; it stops with the test. With
 * TEST_REAL_WORKER=1 it is `@apex/worker` and `@apex/runner`.
 */
export function startFakeWorker({ baseUrl, workerToken, slots = 8 }) {
  if (process.env.TEST_REAL_WORKER) return startRealWorker({ baseUrl, workerToken, slots });
  const id = { workerId: `fake-${randomUUID()}`, instanceId: randomUUID() };
  const about = { ...id, provider: "test", isolation: "container" };
  const running = new Map();
  const stopped = new AbortController();
  const errors = [];

  const post = (path, body, signal) =>
    fetch(`${baseUrl}/api/worker${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${workerToken}` },
      body: JSON.stringify(body),
      signal,
    });

  const beat = async () => {
    const sandboxes = [...running].map(([runId, { run }]) => ({ runId, attempt: run.attempt, state: "running" }));
    const response = await post("/heartbeat", { ...about, slots, sandboxes });
    if (!response.ok) return;
    for (const { runId } of (await response.json()).destroy ?? []) running.get(runId)?.runner.stop.abort();
  };

  const start = (run) => {
    const runner = new Runner(baseUrl, run);
    running.set(run.runId, { run, runner });
    void runner
      .play()
      .catch((err) => {
        if (!stopped.signal.aborted) errors.push(err);
      })
      .then(() => post(`/sandboxes/${encodeURIComponent(run.runId)}/exited`, { ...id, attempt: run.attempt, stage: "run", exitCode: 0 }))
      .catch(() => {})
      .finally(() => running.delete(run.runId));
  };

  const heartbeat = setInterval(() => void beat().catch(() => {}), 1_000);
  const loop = (async () => {
    while (!stopped.signal.aborted) {
      const free = slots - running.size;
      if (free <= 0) {
        await sleep(20);
        continue;
      }
      try {
        const response = await post("/claim", { ...about, slots: free }, stopped.signal);
        if (response.ok) for (const run of (await response.json()).runs) start(run);
        else await sleep(100);
      } catch {
        await sleep(100);
      }
    }
  })();

  const worker = {
    ...id,
    /** What went wrong in the runners, for a test to check at its end. */
    errors,
    async stop() {
      stopped.abort();
      clearInterval(heartbeat);
      for (const { runner } of running.values()) runner.stop.abort();
      await loop;
    },
  };
  cleanups.unshift(() => worker.stop());
  return worker;
}
