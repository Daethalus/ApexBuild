// What a run may touch (src/confinement.ts) and what a refusal says (src/chain.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Agent, Confinement } from "@apex/agent";

import { runChain } from "../src/chain.ts";
import { confinementFor } from "../src/confinement.ts";

test("only a sandbox or exactly `fullAccess: true` lifts guarded mode", () => {
  assert.equal(confinementFor({ isolation: "container" }), "sandbox");
  assert.equal(confinementFor({ isolation: "vm" }), "sandbox");
  assert.equal(confinementFor({ isolation: "none", fullAccess: true }), "sandbox");
  const odd: unknown[] = [undefined, null, false, "true", "yes", 1, {}, []];
  for (const fullAccess of odd) {
    assert.equal(confinementFor({ isolation: "none", fullAccess } as never), "workdir");
  }
  for (const isolation of [undefined, null, "", "None", "docker"]) {
    assert.equal(confinementFor({ isolation } as never), "workdir");
    assert.equal(confinementFor({ isolation, fullAccess: true } as never), "workdir");
  }
});

test("a runtime that can't run guarded says where the user can change that", async () => {
  const agent: Agent = { listModels: async () => [], run: async () => ({ status: "completed" }) };
  const chain = (confinement: Confinement, guardedAdvice?: string) =>
    runChain([{ id: "x", name: "X", model: { id: "m", name: "M" } }], {
      load: async () => ({ status: "ok", agent }),
      confinement,
      ...(guardedAdvice && { guardedAdvice }),
      run: async () => ({ outcome: { status: "completed" }, started: true }),
      onAttempt() {},
      signal: new AbortController().signal,
      log() {},
    });
  assert.deepEqual(await chain("workdir"), { status: "failed", error: "X can't run outside a sandbox." });
  assert.deepEqual(await chain("workdir", "Turn it on."), {
    status: "failed",
    error: "X can't run outside a sandbox. Turn it on.",
  });
  assert.deepEqual(await chain("sandbox"), { status: "completed" });
});
