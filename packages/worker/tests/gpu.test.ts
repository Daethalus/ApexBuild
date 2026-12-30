import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";

import { GpuLoad } from "@apex/provider/gpu-load";

import { localGpuLoad } from "../src/local-gpu.ts";
import { FakeProvider, makeWorker, StubBackend, waitFor } from "./fakes.ts";

/** A GpuLoad whose clock and `nvidia-smi` the test has in its hands. */
function fakeGpu(t: TestContext) {
  const state = { at: 0, starts: 0, logs: [] as string[], print: (_text: string) => {}, end: (_why: string | null) => {} };
  const load = new GpuLoad({
    log: (...args) => state.logs.push(args.join(" ")),
    now: () => state.at,
    retryMs: 10,
    run: (out, signal) =>
      new Promise((resolve) => {
        state.starts++;
        Object.assign(state, { print: out, end: resolve });
        signal.addEventListener("abort", () => resolve("stopped"), { once: true });
      }),
  });
  t.after(() => load.close());
  return { state, load };
}

test("each GPU's use is the average of the last five seconds", (t) => {
  const { state, load } = fakeGpu(t);
  assert.equal(load.read(), undefined);
  state.print("0, 10\n1, 0\n0, 2");
  assert.deepEqual(load.read(), [10, 0], "half a line isn't one");
  state.print("0\r\n1, 100\r\n");
  assert.deepEqual(load.read(), [15, 50]);
  for (let second = 0; second < 5; second++) state.print("0, 80\n1, 100\n");
  assert.deepEqual(load.read(), [80, 100]);
  assert.equal(state.starts, 1);
});

test("a GPU that doesn't tell its use is left out, and an old number isn't today's", (t) => {
  const { state, load } = fakeGpu(t);
  load.read();
  state.print("0, [N/A]\n1, 30\n");
  assert.deepEqual(load.read(), [30]);
  state.at += 11_000;
  assert.equal(load.read(), undefined);
  state.print("1, 40\n");
  assert.deepEqual(load.read(), [35]);
});

test("it is started again when it ends, and the same problem is logged once", async (t) => {
  const { state, load } = fakeGpu(t);
  load.read();
  state.print("0, 30\n");
  for (const starts of [2, 3]) {
    state.end("No driver.");
    await waitFor("another start", () => state.starts === starts);
    assert.equal(load.read(), undefined);
  }
  assert.deepEqual(state.logs, ["Can't tell how busy the GPU is: No driver."]);
  state.end(null);
  await waitFor("the end", () => load.missing);
  assert.equal(state.starts, 3);
});

/** A directory for PATH, with this `nvidia-smi`. */
function withNvidiaSmi(t: TestContext, script: string | null) {
  const folder = mkdtempSync(path.join(tmpdir(), "apex-gpu-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  if (script !== null) {
    writeFileSync(path.join(folder, "nvidia-smi"), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(folder, "nvidia-smi"), 0o755);
  }
  const logs: string[] = [];
  const load = localGpuLoad({ env: { PATH: folder, APEX_WORKER_TOKEN: "40" }, log: (...args) => logs.push(args.join(" ")) });
  t.after(() => load.close());
  return { load, logs };
}

const unix = { skip: process.platform === "win32" && "a shell script stands in for nvidia-smi" };

test("this machine's nvidia-smi is asked, without the worker's token, and ends with the worker", unix, async (t) => {
  const { load } = withNvidiaSmi(t, 'echo "0, ${APEX_WORKER_TOKEN:-7}"\nexec /bin/sleep 60');
  await waitFor("the GPU's use", () => load.read());
  assert.deepEqual(load.read(), [7]);
  await load.close();
  assert.equal(load.read(), undefined);
});

test("what nvidia-smi says is wrong is logged; without one there is nothing to say", unix, async (t) => {
  const broken = withNvidiaSmi(t, 'echo "0, 5"\necho "NVIDIA-SMI has failed."\nexit 9');
  broken.load.read();
  await waitFor("the reason", () => broken.logs.length);
  assert.deepEqual(broken.logs, ["Can't tell how busy the GPU is: NVIDIA-SMI has failed."]);
  const none = withNvidiaSmi(t, null);
  none.load.read();
  await waitFor("it is missing", () => none.load.missing);
  assert.deepEqual(none.logs, []);
});

test("heartbeats say how busy the GPUs are: by this machine, else by the provider, else nothing", async (t) => {
  const { state, load } = fakeGpu(t);
  const backend = new StubBackend();
  const provider: FakeProvider & { gpuPercents?: () => number[] } = new FakeProvider();
  provider.gpuPercents = () => [60];
  const { worker } = makeWorker(backend, provider, 4, { gpuLoad: load });
  t.after(() => worker.stop());
  const reported = async () => {
    await worker.heartbeat();
    return backend.heartbeats.at(-1)!.load!.gpuPercents;
  };
  worker.start();
  await waitFor("the provider", () => backend.claims.length);
  assert.equal(await reported(), undefined, "this machine can tell, but hasn't yet");
  state.print("0, 20\n");
  assert.deepEqual(await reported(), [20]);
  state.end(null);
  await waitFor("it is missing", () => load.missing);
  assert.deepEqual(await reported(), [60]);
  delete provider.gpuPercents;
  assert.equal(await reported(), undefined);
});
