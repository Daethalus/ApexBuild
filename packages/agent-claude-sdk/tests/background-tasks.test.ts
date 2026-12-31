// End-to-end tests of how a turn ends while Claude Code still runs something
// in the background: the real SDK and Claude Code, against a scripted
// Anthropic API on localhost. Skipped where the SDK's Claude Code binary isn't
// installed for this platform, and on Windows (the commands are POSIX shell).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { api, bash, configDir, options, runTurn, text, turns } from "./claude-code.ts";

/** True while `pid` runs (a zombie, killed but not yet reaped, doesn't count). */
function alive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
  } catch {
    return process.platform !== "linux";
  }
}

test("a reply ends the turn and stops what still runs in the background", options, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-claude-pid-"));
  const pidFile = path.join(dir, "bg.pid");
  api.reset((r) => {
    if (turns(r) === 0) {
      // The command replaces its shell, so the pid it writes is the sleep's.
      return bash({
        command: `echo $$ > ${pidFile} && exec sleep 300`,
        description: "Test server",
        run_in_background: true,
      });
    }
    if (turns(r) === 1) return "FINAL ANSWER";
    return "WOKEN AGAIN";
  });
  try {
    const run = await runTurn();

    assert.deepEqual(run.outcome, { status: "completed" });
    assert.equal(run.reply, "FINAL ANSWER");
    // Nothing woke the model again, and the turn didn't wait for the command.
    assert.equal(api.requests.length, 2);
    assert.ok(run.seconds < 30, `the turn took ${run.seconds}s`);
    const stopped = 'stopping 1 background task(s) still running: "Test server"';
    assert.ok(run.logs.some((l) => l.includes(stopped)), run.logs.join("\n"));
    // The command is gone with Claude Code.
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(pid > 0);
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(pid), false, `background command ${pid} still runs`);
    // The transcript, saved for the next turn, has the reply.
    assert.match(run.transcript, /FINAL ANSWER/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a command that ends before the reply still reports to the model", options, async () => {
  api.reset((r) => {
    if (turns(r) === 0) {
      const command = "sleep 1; echo built";
      return bash({ command, description: "Build", run_in_background: true });
    }
    // Waits for the build the way a model would, then answers.
    if (turns(r) === 1) return bash({ command: "sleep 3; echo waited", description: "Wait" });
    return "DONE";
  });
  const run = await runTurn();

  assert.deepEqual(run.outcome, { status: "completed" });
  assert.ok(run.reply.endsWith("DONE"), run.reply);
  // Nothing was left running at the reply, so nothing was stopped.
  const stopped = "background task(s) still running";
  assert.ok(!run.logs.some((l) => l.includes(stopped)), run.logs.join("\n"));
  // The build's completion reached the model while it worked.
  const notice = /Background command "Build" completed/;
  const notified = api.requests.some((r) => r.messages.some((m) => notice.test(text(m))));
  assert.ok(notified, "the build's task notification didn't reach the model");
});

test("a turn without background work ends as before", options, async () => {
  api.reset(() => "HELLO");
  const run = await runTurn();

  assert.deepEqual(run.outcome, { status: "completed" });
  assert.equal(run.reply, "HELLO");
  // From the stream's `content_block_stop`.
  assert.deepEqual(run.writes, ["HELLO", "[end]"]);
  assert.equal(api.requests.length, 1);
  assert.ok(!run.logs.some((l) => l.includes("background task(s)")), run.logs.join("\n"));
});

test("continues from the transcript after losing both workdir and Claude config", options, async () => {
  api.reset(() => "The first answer.");
  const first = await runTurn();
  assert.deepEqual(first.outcome, { status: "completed" });
  // runTurn already removed the whole sandbox. Drop even the CLI's own copy.
  await rm(configDir, { recursive: true });
  await mkdir(configDir);
  api.reset(() => "The second answer.");
  const second = await runTurn(first.transcript);
  assert.deepEqual(second.outcome, { status: "completed" });
  assert.equal(api.requests.length, 1);
  const messages = api.requests[0].messages.filter((m) => m.role !== "system");
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.match(text(messages[0]), /go/);
  assert.match(text(messages[1]), /The first answer/);
  assert.match(text(messages[2]), /continue/);
});

/** The scripted API counts one token in and one out per request. */
const ONE_REQUEST = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 };

test("a resumed session reports only what each run used", options, async () => {
  api.reset(() => "HELLO");
  const first = await runTurn();
  assert.deepEqual(first.usage.at(-1)?.tokens, ONE_REQUEST);
  const cost = first.usage.at(-1)!.costUsd!;
  assert.ok(cost > 0);

  let saved = first.transcript;
  for (let i = 0; i < 2; i++) {
    const next = await runTurn(saved);
    assert.deepEqual(next.outcome, { status: "completed" });
    assert.deepEqual(next.usage.at(-1)?.tokens, ONE_REQUEST);
    assert.ok(Math.abs(next.usage.at(-1)!.costUsd! - cost) < 1e-9);
    saved = next.transcript;
  }
});

test("a stopped run reports what it used", options, async () => {
  const stop = new AbortController();
  api.reset(() => {
    setTimeout(() => stop.abort(), 1_000);
    return bash({ command: "sleep 60", description: "Wait" });
  });
  const run = await runTurn(undefined, stop.signal);
  assert.deepEqual(run.outcome, { status: "aborted" });
  assert.deepEqual(run.usage.at(-1)?.tokens, ONE_REQUEST);

  // The next run goes on from the stopped one's totals.
  api.reset(() => "HELLO");
  const next = await runTurn(run.transcript);
  assert.deepEqual(next.outcome, { status: "completed" });
  assert.deepEqual(next.usage.at(-1)?.tokens, ONE_REQUEST);
});

test("reports usage and the context while the run goes on", options, async () => {
  api.reset((r) => {
    api.cached = { cache_read_input_tokens: turns(r) * 1000, cache_creation_input_tokens: 500 };
    return turns(r) === 0 ? bash({ command: "true", description: "Nothing" }) : "DONE";
  });
  const run = await runTurn();
  assert.deepEqual(run.outcome, { status: "completed" });
  const [first] = run.usage;
  assert.deepEqual(first.tokens, { input: 1, cacheRead: 0, cacheWrite: 500, output: 1 }, "after the first response");
  assert.equal(first.costUsd, undefined, "the cost comes with the result");
  assert.deepEqual(run.usage.at(-1)?.tokens, { input: 2, cacheRead: 1000, cacheWrite: 1000, output: 2 });
  assert.ok(run.usage.at(-1)!.costUsd! > 0);

  const contexts = run.progress.flatMap((update) => update.context ?? []);
  assert.equal(contexts[0].tokens, 502);
  const known = contexts.findIndex((context) => context.window);
  assert.equal(contexts[known].tokens, 502, "the window is known once the first tool ran");
  assert.equal(contexts.at(-1)?.tokens, 1502, "the last response's, not the run's");
  assert.ok(contexts.at(-1)?.window);
});

test("reports that Claude Code summarized the conversation", options, async () => {
  api.reset((r) => {
    const first = api.requests.length === 1;
    api.cached = first ? { cache_read_input_tokens: 990_000 } : {};
    return first ? bash({ command: "true", description: "Nothing" }) : "DONE";
  });
  const run = await runTurn();
  assert.deepEqual(run.outcome, { status: "completed" });
  assert.ok(run.progress.some((update) => update.step === "Summarizing the conversation"));
  assert.equal(run.progress.findLast((update) => update.compactions)?.compactions, 1);
  assert.equal(run.progress.findLast((update) => update.context)?.context?.tokens, 2);
});
