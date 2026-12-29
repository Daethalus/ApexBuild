import assert from "node:assert/strict";
import { test } from "node:test";

import { type Machine, MachineLoad, sumDisks } from "../src/load.ts";

const GB = 1024 ** 3;

/** A machine whose clock and counters the test moves. */
function fakeMachine() {
  const state = {
    at: 0,
    busy: 5_000,
    total: 20_000,
    free: 12 * GB as number | null,
    disk: null as { read: number; written: number } | null,
  };
  const machine: Machine = {
    now: () => state.at,
    cpu: () => ({ busy: state.busy, total: state.total }),
    memory: () => (state.free === null ? null : { freeBytes: state.free, totalBytes: 32 * GB }),
    disk: () => state.disk,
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

test("what the disks read and write is the average since the last heartbeat", () => {
  const { load, pass, state } = fakeMachine();
  const after = (ms: number, disk: typeof state.disk) => {
    pass(ms, 0);
    state.disk = disk;
    return load.read().disk;
  };
  assert.equal(after(5_000, { read: 7 * GB, written: GB }), undefined, "nothing to compare with yet");
  assert.deepEqual(after(5_000, { read: 7 * GB + 10_000, written: GB + 2 }), {
    readBytesPerSecond: 2_000,
    writtenBytesPerSecond: 0,
  });
  const same = { readBytesPerSecond: 2_000, writtenBytesPerSecond: 0 };
  assert.deepEqual(after(100, { read: 8 * GB, written: GB + 2 }), same, "100 ms are no measure");
  assert.equal(after(5_000, { read: 10, written: 2 * GB }), undefined, "a disk was removed");
  assert.deepEqual(after(2_000, { read: 10, written: 2 * GB + 5_000 }), {
    readBytesPerSecond: 0,
    writtenBytesPerSecond: 2_500,
  });
  assert.equal(after(5_000, null), undefined);
});

test("only the disks themselves count, in sectors of 512 bytes", () => {
  const diskstats = `
   7       0 loop0 11 0 28 3 0 0 0 0 0 4 3 0 0 0 0 0 0
 259       0 nvme0n1 3722 546 200780 474 1489 8337 2747128 12847 0 1268 13488 0 0 0 0 36 166
 259       1 nvme0n1p1 3700 546 200000 470 1489 8337 2747128 12847 0 1268 13488
   8       0 sda 107 0 20 73 5 0 2 0 0 68 73
 253       0 dm-0 4000 0 200000 480 9000 0 2747128 13000 0 1300 13480
`;
  const disks = new Set(["nvme0n1", "sda"]);
  assert.deepEqual(sumDisks(diskstats, (name) => disks.has(name)), { read: 200_800 * 512, written: 2_747_130 * 512 });
  assert.equal(sumDisks(diskstats, () => false), null);
  assert.equal(sumDisks("", () => true), null);
});

test("this machine tells its memory", () => {
  const { memory } = new MachineLoad().read();
  if (process.platform === "darwin") return assert.equal(memory, undefined);
  assert.ok(memory && memory.usedBytes > 0 && memory.usedBytes <= memory.totalBytes);
});
