// What the user sends the agent while it works, between the backend's command
// stream and the runtime.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SteeredText } from "@apex/agent";
import type { AssignedFile } from "@apex/protocol/files";

import { Steering } from "../src/steering.ts";

const file = (name: string): AssignedFile => ({
  id: name,
  name,
  path: `files/${name}`,
  contentType: "text/plain",
  size: 5,
});

function setUp(restore: (files: AssignedFile[]) => Promise<{ missing: AssignedFile[] }> = async () => ({ missing: [] })) {
  const logged: string[] = [];
  const steering = new Steering({ restore, log: (...args) => logged.push(args.join(" ")) });
  return { steering, logged };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a message sent again after a reconnect is given once", async () => {
  const { steering } = setUp();
  const taken: string[] = [];
  steering.listen(({ text }) => taken.push(text));
  steering.receive({ id: "one", text: "First" });
  steering.receive({ id: "one", text: "First" });
  await settled();
  steering.read("one");
  steering.receive({ id: "one", text: "First" });
  steering.receive({ id: "two", text: "Second" });
  await settled();
  assert.deepEqual(taken, ["First", "Second"]);
});

test("the next runtime gets what the one before it didn't read", async () => {
  const { steering } = setUp();
  steering.receive({ id: "one", text: "First" });
  steering.receive({ id: "two", text: "Second" });
  await settled();
  const first: string[] = [];
  const stop = steering.listen(({ id }) => first.push(id));
  assert.deepEqual(first, ["one", "two"], "it may have come before the agent started");
  steering.read("one");
  stop();
  steering.receive({ id: "three", text: "Third" });
  await settled();
  assert.deepEqual(first, ["one", "two"]);

  const second: string[] = [];
  steering.listen(({ id }) => second.push(id));
  assert.deepEqual(second, ["two", "three"]);
});

test("a message comes with its files, and doesn't overtake one whose files take longer", async () => {
  const { promise: downloaded, resolve } = Promise.withResolvers<void>();
  const { steering } = setUp(async (files) => {
    if (files.some(({ name }) => name === "big.txt")) await downloaded;
    return { missing: files.filter(({ name }) => name === "lost.txt") };
  });
  const taken: SteeredText[] = [];
  steering.listen((message) => taken.push(message));
  steering.receive({ id: "one", text: "Read these", files: [file("big.txt"), file("lost.txt")] });
  steering.receive({ id: "two", text: "And then?" });
  await settled();
  assert.equal(taken.length, 0);
  resolve();
  await settled();
  assert.deepEqual(taken.map(({ id }) => id), ["one", "two"]);
  const [listed, missing] = taken[0].text.split("\n\n").slice(1);
  assert.match(listed, /files\/big\.txt \(text\/plain, 5 B\)/);
  assert.doesNotMatch(listed, /lost\.txt/);
  assert.match(missing, /lost\.txt/);
  assert.equal(taken[1].text, "And then?");
});

test("a failed download or a runtime that throws doesn't lose the message", async () => {
  const { steering, logged } = setUp(async () => {
    throw new Error("The network is down");
  });
  const taken: SteeredText[] = [];
  steering.listen(() => {
    throw new Error("Too late");
  });
  steering.listen((message) => taken.push(message));
  steering.receive({ id: "one", text: "Read this", files: [file("notes.txt")] });
  await settled();
  assert.match(taken[0].text, /^Read this\n\n.*notes\.txt/s);
  assert.ok(logged.some((line) => line.includes("Too late")));
});
