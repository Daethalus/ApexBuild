// What the runner records when a signal ends it: the agent's tool calls, the process list, the reason line,
// and that it still dies of the same signal. The last test starts a real
// child process and signals it; everything else reads a fake /proc.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

import type { ChatTool } from "@apex/protocol/sessions";

import {
  describeSignal,
  formatProcesses,
  parseProcStat,
  processSnapshot,
  RUNNER_TITLE,
  signalReport,
  summarizeInput,
  ToolActivity,
} from "../src/signals.ts";

const roots: string[] = [];
after(() => Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))));

async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-runner-signals-"));
  roots.push(dir);
  return dir;
}

const tool = (id: string, state: ChatTool["state"], input: Record<string, unknown> = {}): ChatTool => ({
  id,
  name: "bash",
  state,
  input,
});

test("summarizeInput: a shell tool's command, else the input as JSON, in one short line", () => {
  assert.equal(summarizeInput({ command: "cd app &&\n  pkill -f src/index.ts" }), "cd app && pkill -f src/index.ts");
  assert.equal(summarizeInput({ path: "a.ts" }), '{"path":"a.ts"}');
  assert.equal(summarizeInput(undefined), "");
  const long = summarizeInput({ command: "x".repeat(1_000) });
  assert.equal(long.length, 300);
  assert.ok(long.endsWith("…"));
});

test("ToolActivity: tracks the calls running and keeps the last 8 that ended", () => {
  const activity = new ToolActivity();
  activity.update(tool("a", "input-streaming"));
  assert.deepEqual(activity.running(), []);
  activity.update(tool("a", "input-available", { command: "npm run dev" }), new Date("2026-11-25T22:00:00Z"));
  // A repeated update doesn't restart the clock.
  activity.update(tool("a", "input-available", { command: "npm run dev" }), new Date("2026-11-25T22:00:05Z"));
  assert.deepEqual(activity.running(), [
    { id: "a", name: "bash", input: "npm run dev", startedAt: "2026-11-25T22:00:00.000Z" },
  ]);
  activity.update(tool("a", "output-error"), new Date("2026-11-25T22:00:10Z"));
  assert.deepEqual(activity.running(), []);
  assert.deepEqual(activity.recent(), [
    {
      id: "a",
      name: "bash",
      input: "npm run dev",
      startedAt: "2026-11-25T22:00:00.000Z",
      endedAt: "2026-11-25T22:00:10.000Z",
      failed: true,
    },
  ]);
  // A result for a call it never saw start is ignored.
  activity.update(tool("zz", "output-available"));
  for (let i = 0; i < 10; i++) {
    activity.observe({ type: "tool-updated", messageId: "m", tool: tool(`t${i}`, "input-available") });
    activity.observe({ type: "tool-updated", messageId: "m", tool: tool(`t${i}`, "output-available") });
  }
  assert.deepEqual(
    activity.recent().map((call) => call.id),
    ["t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"]
  );
});

test("parseProcStat: the fields after a name with spaces and parentheses", () => {
  const stat = "4242 (my (odd) name) S 7 4242 4242 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 51234 1000 2560 18446744073709551615";
  assert.deepEqual(parseProcStat(stat), {
    name: "my (odd) name",
    state: "S",
    ppid: 7,
    pgid: 4242,
    startTicks: 51234,
    rssPages: 2560,
  });
  assert.equal(parseProcStat("garbage"), undefined);
});

/** A fake /proc: uptime and a few processes, one of them a kernel thread. */
async function fakeProc(uptimeS: number, processes: { pid: number; ppid: number; start: number; name: string; cmdline: string[] }[]) {
  const proc = await tempDir();
  await writeFile(path.join(proc, "uptime"), `${uptimeS}.42 1.00\n`);
  await mkdir(path.join(proc, "self"));
  for (const p of processes) {
    const dir = path.join(proc, String(p.pid));
    await mkdir(dir);
    const fields = [p.pid, `(${p.name})`, "S", p.ppid, p.pid, ...Array(16).fill(0), p.start, 1_000, 25_600];
    await writeFile(path.join(dir, "stat"), `${fields.join(" ")}\n`);
    await writeFile(path.join(dir, "cmdline"), p.cmdline.length ? `${p.cmdline.join("\0")}\0` : "");
  }
  return proc;
}

test("processSnapshot: user processes from /proc with their age, memory and command line", async () => {
  const proc = await fakeProc(1_080, [
    { pid: 1, ppid: 0, start: 10, name: "node", cmdline: ["node", "/opt/apex/runtime/guest/run.mjs"] },
    { pid: 2, ppid: 0, start: 0, name: "kthreadd", cmdline: [] },
    { pid: 9, ppid: 2, start: 0, name: "kworker/0:1", cmdline: [] },
    // The runner renamed: its title, then NULs where the rest of argv was.
    { pid: 50, ppid: 1, start: 200, name: "apex-runner", cmdline: ["apex-runner", "", "", ""] },
    { pid: 700, ppid: 50, start: 107_900, name: "pkill", cmdline: ["pkill", "-f", "src/index.ts"] },
    { pid: 701, ppid: 1, start: 107_000, name: "zombie", cmdline: [] },
  ]);
  const snapshot = processSnapshot(proc);
  assert.ok(snapshot);
  assert.equal(snapshot.total, 4);
  assert.deepEqual(
    snapshot.processes.map((p) => [p.pid, p.ppid, p.ageS, p.rssMiB, p.command]),
    [
      [1, 0, 1080, 100, "node /opt/apex/runtime/guest/run.mjs"],
      [50, 1, 1078, 100, "apex-runner"],
      [700, 50, 1, 100, "pkill -f src/index.ts"],
      [701, 1, 10, 100, "[zombie]"],
    ]
  );
  assert.deepEqual(formatProcesses(snapshot.processes.slice(2, 3), 700), [
    "700 ppid=50 pgid=700 S 1s 100MiB pkill -f src/index.ts  <- this runner",
  ]);
  assert.equal(processSnapshot(path.join(proc, "missing")), undefined);
});

test("processSnapshot: keeps the 40 youngest when there are more", async () => {
  const processes = Array.from({ length: 60 }, (_, i) => ({
    pid: 100 + i,
    ppid: 1,
    start: i * 100,
    name: "sleep",
    cmdline: ["sleep", String(i)],
  }));
  const snapshot = processSnapshot(await fakeProc(100, processes));
  assert.ok(snapshot);
  assert.equal(snapshot.total, 60);
  assert.equal(snapshot.processes.length, 40);
  assert.equal(snapshot.processes[0]?.pid, 120);
  assert.equal(snapshot.processes.at(-1)?.pid, 159);
});

test("describeSignal: what the agent was running, else its last tool call", () => {
  const now = new Date("2026-11-25T22:21:28Z");
  const call = {
    id: "a",
    name: "bash",
    input: "pkill -f src/index.ts",
    startedAt: "2026-11-25T22:21:27Z",
  };
  assert.equal(
    describeSignal("SIGTERM", [call], [], now),
    "The runner was killed (SIGTERM) while the agent ran bash: pkill -f src/index.ts"
  );
  assert.equal(
    describeSignal("SIGTERM", [call, { ...call, id: "b" }], [], now),
    "The runner was killed (SIGTERM) while the agent ran bash: pkill -f src/index.ts (and 1 more tool calls)"
  );
  assert.equal(
    describeSignal("SIGINT", [], [{ ...call, endedAt: "2026-11-25T22:21:25Z" }], now),
    "The runner was killed (SIGINT); no tool was running, the last one ended 3 s before: bash: pkill -f src/index.ts"
  );
  assert.equal(describeSignal("SIGHUP", [], [], now), "The runner was killed (SIGHUP).");
  const long = describeSignal("SIGTERM", [{ ...call, input: "x".repeat(300) }], [], now);
  assert.ok(long.length <= 290);
});

test("signalReport: the details a runner_signaled issue carries", async () => {
  const proc = await fakeProc(100, [
    { pid: 1, ppid: 0, start: 0, name: "node", cmdline: ["node", "run.mjs"] },
  ]);
  const activity = new ToolActivity();
  activity.update(tool("a", "input-available", { command: "killall node" }));
  const report = signalReport("SIGTERM", activity, proc);
  assert.equal(report.summary, "The runner was killed (SIGTERM) while the agent ran bash: killall node");
  assert.equal(report.details.signal, "SIGTERM");
  assert.equal(report.details.processCount, 1);
  assert.deepEqual(report.details.processes, ["1 ppid=0 pgid=1 S 100s 100MiB node run.mjs"]);
  assert.equal((report.details.toolsRunning as unknown[]).length, 1);
  assert.ok(String(report.details.hint).includes(`\`${RUNNER_TITLE}\``));
});

test("a signalled runner reports, logs, names the tool on stderr and still dies of the signal", async (t) => {
  if (process.platform === "win32") return t.skip("no POSIX signals");
  const dir = await tempDir();
  const script = path.join(dir, "child.mjs");
  const signals = pathToFileURL(path.resolve(import.meta.dirname, "../src/signals.ts")).href;
  await writeFile(
    script,
    `import { reportFatalSignals, ToolActivity } from ${JSON.stringify(signals)};
const activity = new ToolActivity();
activity.update({ id: "a", name: "bash", state: "input-available", input: { command: "pkill node" } });
reportFatalSignals({
  activity,
  report: async (report) => console.log("REPORTED " + JSON.stringify(report.details.toolsRunning)),
  log: (...args) => console.log(...args),
});
console.log("READY");
setInterval(() => {}, 1000);
`
  );
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child never got ready: ${stderr}`)), 10_000);
    child.stdout.on("data", () => {
      if (!stdout.includes("READY")) return;
      clearTimeout(timer);
      resolve();
    });
  });
  child.kill("SIGTERM");
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    child.on("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]))
  );
  assert.equal(code, null);
  assert.equal(signal, "SIGTERM");
  assert.match(stdout, /The runner was killed \(SIGTERM\) while the agent ran bash: pkill node/);
  assert.match(stdout, /REPORTED \[\{"id":"a","name":"bash","input":"pkill node"/);
  if (process.platform === "linux") {
    assert.match(stdout, /Processes when SIGTERM arrived/);
    assert.match(stdout, /<- this runner/);
  }
  assert.equal(
    stderr.trim().split("\n").at(-1),
    "The runner was killed (SIGTERM) while the agent ran bash: pkill node"
  );
});
