// The user-visible bug: a provider answering 429 "RateLimit.Exceeded" ended
// the run. Pi's session retries the failed request instead, for as long as
// RETRY_SETTINGS allows (agent-pi/src/retry.ts).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../../scripts/test-env.ts";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { RETRY_SETTINGS } from "../src/retry.ts";

const RATE_LIMITED =
  '429 {"type":"error","error":{"type":"RateLimit.Exceeded","message":"Rate limit exceeded. Please try again later."}}';

test("a rate-limited request is retried, not failed", async () => {
  // No host Pi login, and a key so the model counts as available.
  const dir = await mkdtemp(path.join(tmpdir(), "apex-pi-rate-limit-"));
  const previousHome = process.env.PI_CODING_AGENT_DIR;
  const previousKey = process.env.ANTHROPIC_API_KEY;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.ANTHROPIC_API_KEY = "test-key";
  try {
    const runtime = await ModelRuntime.create({ modelsPath: null });
    const model = runtime.getModel("anthropic", "claude-opus-5-5");
    assert.ok(model);

    // Two 429s, then the retried request succeeds.
    let requests = 0;
    (runtime as any).streamSimple = () => {
      requests++;
      const stream = new AssistantMessageEventStream();
      const partial: AssistantMessage = {
        role: "assistant",
        content: [],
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
        stopReason: requests <= 2 ? "error" : "stop",
        ...(requests <= 2
          ? { errorMessage: RATE_LIMITED }
          : { content: [{ type: "text" as const, text: "done" }] }),
        timestamp: Date.now(),
      };
      stream.push({ type: "start", partial } as any);
      if (partial.stopReason === "error") {
        stream.push({ type: "error", reason: "error", error: partial } as any);
        stream.end();
      } else {
        stream.push({ type: "done", reason: "stop", message: partial } as any);
        stream.end(partial);
      }
      return stream;
    };

    // The real budget, with its delays shortened so the test stays quick.
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { ...RETRY_SETTINGS, baseDelayMs: 1, maxAgentDelayMs: 2 },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: "test",
      appendSystemPromptOverride: () => [],
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      modelRuntime: runtime,
      model,
      tools: [],
      customTools: [],
      resourceLoader,
      sessionManager: SessionManager.inMemory(dir),
      settingsManager,
    });
    const retries: { attempt: number; maxAttempts: number; errorMessage: string }[] = [];
    session.subscribe((event: any) => {
      if (event.type === "auto_retry_start") retries.push(event);
    });
    let lastText: string | undefined;
    try {
      await session.prompt("hello", { expandPromptTemplates: false });
      lastText = session.getLastAssistantText();
    } finally {
      session.dispose();
    }

    assert.equal(requests, 3, "the 429 was retried twice");
    assert.equal(retries.length, 2);
    assert.deepEqual(
      retries.map((r) => [r.attempt, r.maxAttempts]),
      [
        [1, RETRY_SETTINGS.maxRetries],
        [2, RETRY_SETTINGS.maxRetries],
      ]
    );
    assert.match(retries[0].errorMessage, /RateLimit\.Exceeded/);
    assert.equal(lastText, "done");
  } finally {
    if (previousHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousHome;
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
  }
});
