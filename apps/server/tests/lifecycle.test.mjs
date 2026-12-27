// The drain when the server stops: the process-wide flag, the closers that run
// once when it flips, and the 503 a stopping server answers with.
//
// One test with subtests, because the drain is process-wide: the order of the
// cases is the order they can happen in.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  beginDrain,
  drainingResponse,
  isDraining,
  onDrain,
} from "../src/server/lifecycle.ts";

/** Every closer appends here, so the subtests check the real order. */
const calls = [];

test("draining the process", async (t) => {
  await t.test("a fresh process is not draining, and its closers wait", () => {
    assert.equal(isDraining(), false);
    onDrain("first test closer", () => calls.push("first"));
    onDrain("second test closer", () => calls.push("second"));
    assert.deepEqual(calls, [], "nothing runs before the drain");
  });

  await t.test("the drain runs every closer once, in registration order", () => {
    onDrain("third test closer", () => calls.push("third"));
    beginDrain();
    assert.equal(isDraining(), true);
    assert.deepEqual(calls, ["first", "second", "third"]);

    // A second drain is a no-op (a second signal exits; it doesn't re-close).
    beginDrain();
    assert.deepEqual(calls, ["first", "second", "third"]);
  });

  await t.test("a closer registered after the drain runs right away", () => {
    const later = [];
    const off = onDrain("late test closer", () => later.push("late"));
    assert.deepEqual(later, ["late"], "already draining: called immediately");
    off();
    off(); // Idempotent: the second call is a no-op.
  });

  await t.test("a closer that throws does not stop the others", () => {
    onDrain("failing test closer", () => {
      throw new Error("boom");
    });
    onDrain("surviving test closer", () => calls.push("survived"));
    assert.deepEqual(calls, ["first", "second", "third", "survived"]);
  });

  await t.test("a draining instance answers 503 and asks the client to retry", async () => {
    const response = drainingResponse();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "1");
    assert.deepEqual(await response.json(), { error: "The server is shutting down." });
  });
});
