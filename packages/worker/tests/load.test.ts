import assert from "node:assert/strict";
import { test } from "node:test";

import { type Machine, MachineLoad } from "../src/load.ts";

const GB = 1024 ** 3;

/** A machine whose clock and counters the test moves. */
function fakeMachine() {
  const state = { at: 0, busy: 5_000, total: 20_000, free: 12 * GB as number | null };
  const machine: Machine = {
    now: () => state.at,
    cpu: () => ({ busy: state.busy, total: state.total }),
    memory: () => (state.free === null ? null : { freeBytes: state.free, totalBytes: 32 * GB }),
  };
  /** `ms` on four cores, which were busy for `busy` of the 4 × `ms`. */
  const pass = (ms: number, busy: number) => {
    state.at += ms;
    state.total += 4 * ms;
    state.busy += busy;
  };
  return { state, pass, load: new MachineLoad(machine) };
}

test("the CPU's use is the average since the last heartbeat, and unknown before the second", () => {
  const { load, pass } = fakeMachine();
  assert.deepEqual(load.read(), { memory: { usedBytes: 20 * GB, totalBytes: 32 * GB } });
  pass(5_000, 5_000);
  assert.equal(load.read().cpuPercent, 25);
  pass(5_000, 20_000);
  assert.equal(load.read().cpuPercent, 100);
});

test("heartbeats close together say the same about the CPU, and lose nothing", () => {
  const { load, pass } = fakeMachine();
  pass(5_000, 10_000);
  assert.equal(load.read().cpuPercent, 50);
  pass(100, 400);
  assert.equal(load.read().cpuPercent, 50, "100 ms are no measure");
  pass(4_900, 9_600);
  assert.equal(load.read().cpuPercent, 50, "the 100 ms count with what follows");
});

test("counters that start over, or say nothing, give no number", () => {
  const { load, pass, state } = fakeMachine();
  pass(5_000, 10_000);
  assert.equal(load.read().cpuPercent, 50);
  Object.assign(state, { at: 10_000, busy: 10, total: 40, free: null });
  assert.deepEqual(load.read(), {});
  pass(5_000, 2_000);
  assert.equal(load.read().cpuPercent, 10);
});

test("this machine tells its memory", () => {
  const { memory } = new MachineLoad().read();
  if (process.platform === "darwin") return assert.equal(memory, undefined);
  assert.ok(memory && memory.usedBytes > 0 && memory.usedBytes <= memory.totalBytes);
});
