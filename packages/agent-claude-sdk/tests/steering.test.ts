// What the user sends while Claude works: the real SDK and Claude Code,
// against a scripted Anthropic API on localhost (`claude-code.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SteeredText } from "@apex/agent";

import { api, type ApiRequest, bash, options, runTurn, text, turns } from "./claude-code.ts";

/** The user, as the runner passes on what they write. */
class User {
  readonly #waiting: SteeredText[] = [];
  #take: ((message: SteeredText) => void) | undefined;
  /** The runtime takes no more messages. */
  stopped = false;

  listen(take: (message: SteeredText) => void) {
    this.#take = take;
    for (const message of this.#waiting.splice(0)) take(message);
    return () => {
      this.#take = undefined;
      this.stopped = true;
    };
  }

  send(id: string, text: string) {
    if (this.#take) this.#take({ id, text });
    else this.#waiting.push({ id, text });
  }
}

const mentions = (request: ApiRequest, wanted: string) => request.messages.some((m) => text(m).includes(wanted));

test("a message sent during a command is read right away, and the command goes on", options, async () => {
  const user = new User();
  let sentAt = 0;
  let readAt = 0;
  api.reset((r) => {
    if (turns(r) === 0) {
      setTimeout(() => {
        sentAt = Date.now();
        user.send("msg-1", "Use the other port.");
      }, 500);
      return bash({ command: "sleep 9; echo built", description: "Build" });
    }
    if (!readAt && mentions(r, "Use the other port.")) {
      readAt = Date.now();
      return "The other port it is.";
    }
    // Claude Code says when the command it moved has ended.
    return "And it is built.";
  });
  const run = await runTurn(undefined, undefined, user);

  assert.deepEqual(run.outcome, { status: "completed" });
  assert.ok(readAt - sentAt < 6_000, `read after ${readAt - sentAt} ms`);
  assert.deepEqual(run.writes, [
    "[Bash]",
    "[end]",
    "[read msg-1]",
    "The other port it is.",
    "[end]",
    "And it is built.",
    "[end]",
  ]);
  assert.match(run.results[0], /background/i);
  // The command wasn't cut off: the reply waited for it.
  assert.equal(api.requests.length, 3);
  assert.ok(mentions(api.requests[2], 'Background command "Build" completed'));
  assert.ok(run.progress.some((update) => update.step === "Waiting for a command"));
  assert.ok(user.stopped);
});

test("a message sent while Claude writes is answered in the same run, and cuts nothing off", options, async () => {
  const user = new User();
  const words = Array.from({ length: 10 }, (_, i) => `word${i} `);
  api.reset((r) => {
    if (turns(r) > 0) return "ANSWERED";
    setTimeout(() => user.send("msg-1", "One more thing."), 300);
    return { words, everyMs: 100 };
  });
  const run = await runTurn(undefined, undefined, user);

  assert.deepEqual(run.outcome, { status: "completed" });
  assert.equal(run.writes.join(""), `${words.join("")}[end][read msg-1]ANSWERED[end]`);
  assert.equal(api.requests.length, 2);
  // Both requests are in what the run used.
  assert.deepEqual(run.usage.at(-1)?.tokens, { input: 2, cacheRead: 0, cacheWrite: 0, output: 2 });

  // The next run's Claude knows the whole conversation.
  api.reset(() => "OK");
  await runTurn(run.transcript);
  assert.ok(mentions(api.requests[0], "One more thing."));
  assert.ok(mentions(api.requests[0], "ANSWERED"));
});

test("messages sent before Claude starts and together are all read, in order", options, async () => {
  const user = new User();
  user.send("msg-1", "First thing.");
  user.send("msg-2", "Second thing.");
  api.reset(() => "OK");
  const run = await runTurn(undefined, undefined, user);

  assert.deepEqual(run.outcome, { status: "completed" });
  const read = run.writes.filter((write) => write.startsWith("[read"));
  assert.deepEqual(read, ["[read msg-1]", "[read msg-2]"]);
  assert.ok(mentions(api.requests.at(-1)!, "Second thing."));
});

test("a message Claude fails to answer stays unread, and the reply before it stands", options, async () => {
  const user = new User();
  api.reset((r) => {
    if (mentions(r, "One more thing.")) return { status: 400 };
    setTimeout(() => user.send("msg-1", "One more thing."), 100);
    return { words: ["THE ", "REPLY"], everyMs: 300 };
  });
  const run = await runTurn(undefined, undefined, user);

  assert.deepEqual(run.outcome, { status: "completed" });
  assert.equal(run.writes.join(""), "THE REPLY[end]");
});

test("a run that fails before replying leaves the message to the next runtime", options, async () => {
  const user = new User();
  user.send("msg-1", "First thing.");
  api.reset(() => ({ status: 400 }));
  const run = await runTurn(undefined, undefined, user);

  assert.equal(run.outcome.status, "failed");
  assert.deepEqual(run.writes, []);
});
