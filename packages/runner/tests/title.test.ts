// Unit tests for session titling (src/title.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Agent, CompletionRequest } from "@apex/agent";
import { type AssignedRuntime, MAX_SESSION_TITLE_CHARS } from "@apex/protocol/runner";

import type { LoadedRuntime } from "../src/runtimes.ts";
import { cleanTitle, generateTitle, startTitling, titlePrompt } from "../src/title.ts";

const runtime = (id: string): AssignedRuntime => ({
  id,
  name: id,
  model: { id: `${id}-model`, name: `${id} model` },
});

function agent(complete?: Agent["complete"]): LoadedRuntime {
  return {
    status: "ok",
    agent: {
      listModels: async () => [],
      run: async () => ({ status: "completed" }),
      ...(complete && { complete }),
    },
  };
}

const quiet = () => {};

test("cleanTitle keeps the first line, without labels, quotes or a closing period", () => {
  assert.equal(cleanTitle("Fix the login redirect"), "Fix the login redirect");
  assert.equal(cleanTitle('  "Fix the login redirect."  '), "Fix the login redirect");
  assert.equal(cleanTitle("Title: Plan the Q3 launch"), "Plan the Q3 launch");
  assert.equal(cleanTitle("**Title:** Plan the Q3 launch"), "Plan the Q3 launch");
  assert.equal(cleanTitle("# Plan the launch\n\nMore text"), "Plan the launch");
  assert.equal(cleanTitle("\n\n“Résumé tips”\n"), "Résumé tips");
  assert.equal(cleanTitle("Waiting for results..."), "Waiting for results...");
  assert.equal(cleanTitle("Spaces   inside\ttitle"), "Spaces inside title");
  assert.equal(cleanTitle(""), undefined);
  assert.equal(cleanTitle(' "" '), undefined);
});

test("cleanTitle shortens long answers without splitting a character", () => {
  const long = cleanTitle("word ".repeat(40))!;
  assert.ok(long.length <= MAX_SESSION_TITLE_CHARS);
  assert.ok(long.endsWith("…"));

  const emoji = cleanTitle("😀".repeat(60))!;
  assert.ok(emoji.length <= MAX_SESSION_TITLE_CHARS);
  // Every emoji is whole: no lone surrogate before the ellipsis.
  assert.match(emoji, /^(?:😀)+…$/u);
});

test("titlePrompt wraps the message and cuts very long ones", () => {
  assert.equal(titlePrompt("  Hello  "), "<message>\nHello\n</message>");
  const long = titlePrompt("x".repeat(10_000));
  assert.ok(long.length < 4_100);
  assert.ok(long.includes("…"));
});

test("generateTitle asks the runtimes in order until one gives a title", async () => {
  const asked: string[] = [];
  const runtimes: Record<string, LoadedRuntime> = {
    missing: { status: "unavailable", reason: "not installed in this runner" },
    plain: agent(),
    broken: agent(async (request) => {
      asked.push(`broken:${request.model.id}`);
      throw new Error("no credentials");
    }),
    empty: agent(async () => '""'),
    good: agent(async (request: CompletionRequest) => {
      asked.push(`good:${request.model.id}`);
      assert.match(request.prompt, /<message>\nHow do I rotate keys\?\n<\/message>/);
      assert.ok(request.instructions.length > 0);
      return '"Rotating API keys."';
    }),
    later: agent(async () => assert.fail("asked after a title was found")),
  };
  const title = await generateTitle(
    ["missing", "plain", "broken", "empty", "good", "later"].map(runtime),
    "How do I rotate keys?",
    { sessionId: "s", load: async (id) => runtimes[id], signal: new AbortController().signal, log: quiet }
  );
  assert.equal(title, "Rotating API keys");
  assert.deepEqual(asked, ["broken:broken-model", "good:good-model"]);
});

test("generateTitle signs in with the secret chosen for each runtime", async () => {
  const asked: (string | undefined)[] = [];
  const failing = agent(async ({ credential }) => {
    asked.push(credential);
    throw new Error("nope");
  });
  await generateTitle([runtime("a"), runtime("b")], "Hi", {
    sessionId: "s",
    load: async () => failing,
    signal: new AbortController().signal,
    log: quiet,
    secret: (index) => [{ id: "a", name: "CLAUDE_CODE_OAUTH_TOKEN" as const, label: "Work", value: "token" }][index],
  });
  assert.deepEqual(asked, ["CLAUDE_CODE_OAUTH_TOKEN", undefined]);
});

test("generateTitle gives up when no runtime can title", async () => {
  const title = await generateTitle([runtime("a")], "Hi", {
    sessionId: "s",
    load: async () => agent(async () => {
      throw new Error("nope");
    }),
    signal: new AbortController().signal,
    log: quiet,
  });
  assert.equal(title, undefined);
});

test("startTitling reports the title once it arrives", async () => {
  const reported: string[] = [];
  const titling = startTitling([runtime("a")], "Hi", {
    sessionId: "s",
    load: async () => agent(async () => "Greeting"),
    log: quiet,
    report: (title) => reported.push(title),
  });
  await titling.settle(1_000);
  assert.deepEqual(reported, ["Greeting"]);
});

test("startTitling stops waiting after the grace period and drops a late title", async () => {
  const reported: string[] = [];
  let finish!: (title: string) => void;
  let aborted = false;
  const titling = startTitling([runtime("a")], "Hi", {
    sessionId: "s",
    load: async () =>
      agent(
        (_request, { signal }) =>
          new Promise<string>((resolve) => {
            finish = resolve;
            signal.addEventListener("abort", () => (aborted = true));
          })
      ),
    log: quiet,
    report: (title) => reported.push(title),
  });
  const started = Date.now();
  await titling.settle(50);
  assert.ok(Date.now() - started < 1_000);
  assert.ok(aborted, "the completion is aborted");
  finish("Too late");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reported, []);
});
