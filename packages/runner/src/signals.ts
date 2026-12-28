// What the runner saw when a signal ended it. Apex
// itself never stops a runner with a signal it can catch: provider-local uses
// SIGKILL. So a SIGTERM, SIGINT, SIGHUP or SIGQUIT almost always comes from another
// process on the machine. Usually it is a command the agent ran that also matched the
// runner. The runner names itself `apex-runner` (`RUNNER_TITLE`) so that
// patterns meant for this repository's worker or a test server, like
// `pkill -f src/index.ts`, no longer match it, but `pkill -f runner`, its
// pid or `kill -- -1` still reach it.
//
// Before it dies the runner records what the agent was running and which
// processes were alive, on stdout (the console tail), in a `runner_signaled`
// run issue and in its last stderr line (the reason the user sees). Then it
// dies of the same signal, so the exit status the launcher sees is unchanged.
import { readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";

import type { RunnerEventBody } from "@apex/protocol/runner";
import type { ChatTool } from "@apex/protocol/sessions";
import { redactText } from "./redact.ts";

/** The signals that would end the runner and that it can catch. */
export const REPORTED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"] as const;

/** How long the report may hold the runner up. The machine may be shutting down. */
const REPORT_TIMEOUT_MS = 3_000;
/** A tool call's input as recorded: one line, this long at most. */
const INPUT_CHARS = 300;
/** The finished tool calls kept, newest last. */
const RECENT_TOOLS = 8;
/** Processes listed at most (the youngest first: the sender is usually new). */
const MAX_PROCESSES = 40;
const COMMAND_CHARS = 160;
/** `getconf CLK_TCK`: 100 on every Linux Apex runs on. */
const CLOCK_TICKS = 100;
const PAGE_BYTES = 4_096;

export type ToolCallRecord = {
  id: string;
  name: string;
  /** For a shell tool its command, else the input as JSON; one line. */
  input: string;
  startedAt: string;
  endedAt?: string;
  failed?: boolean;
};

/** One line, at most `max` characters. */
function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A tool call's input in one line: the command for a shell tool. */
export function summarizeInput(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  if (typeof input.command === "string") return oneLine(input.command, INPUT_CHARS);
  try {
    return oneLine(JSON.stringify(input), INPUT_CHARS);
  } catch {
    return "";
  }
}

/**
 * The agent's tool calls as the runner reports them (`tool-updated` events):
 * the ones running now and the last few that finished.
 */
export class ToolActivity {
  readonly #running = new Map<string, ToolCallRecord>();
  readonly #recent: ToolCallRecord[] = [];

  /** Feed every event the runner emits; only `tool-updated` matters. */
  observe(event: RunnerEventBody) {
    if (event.type === "tool-updated") this.update(event.tool);
  }

  update(tool: ChatTool, now = new Date()) {
    if (tool.state === "input-streaming") return;
    if (tool.state === "input-available") {
      if (this.#running.has(tool.id)) return;
      this.#running.set(tool.id, {
        id: tool.id,
        name: tool.name,
        input: summarizeInput(tool.input),
        startedAt: now.toISOString(),
      });
      return;
    }
    const call = this.#running.get(tool.id);
    if (!call) return;
    this.#running.delete(tool.id);
    this.#recent.push({
      ...call,
      endedAt: now.toISOString(),
      ...(tool.state === "output-error" && { failed: true }),
    });
    if (this.#recent.length > RECENT_TOOLS) this.#recent.shift();
  }

  /** The tool calls running now, oldest first. */
  running(): ToolCallRecord[] {
    return [...this.#running.values()];
  }

  /** The last finished tool calls, newest last. */
  recent(): ToolCallRecord[] {
    return [...this.#recent];
  }
}

export type ProcessInfo = {
  pid: number;
  ppid: number;
  /** Process group: a shell tool's command and its children share one. */
  pgid: number;
  state: string;
  /** Seconds since it started. */
  ageS: number;
  rssMiB: number;
  /** The command line (the name in brackets when it has none). */
  command: string;
};

/**
 * `/proc/<pid>/stat`, the fields after the name. The name is in parentheses
 * and may contain spaces and parentheses itself, so split after the last `)`.
 */
export function parseProcStat(
  text: string
): { name: string; state: string; ppid: number; pgid: number; startTicks: number; rssPages: number } | undefined {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return undefined;
  const fields = text.slice(close + 2).trim().split(/\s+/);
  // After the name: state(3) ppid(4) pgrp(5) … starttime(22) vsize(23) rss(24).
  const field = (n: number) => Number(fields[n - 3]);
  const ppid = field(4);
  const pgid = field(5);
  const startTicks = field(22);
  const rssPages = field(24);
  if (![ppid, pgid, startTicks, rssPages].every(Number.isFinite)) return undefined;
  return { name: text.slice(open + 1, close), state: fields[0] ?? "?", ppid, pgid, startTicks, rssPages };
}

/**
 * The machine's processes from `/proc`, without kernel threads. Synchronous
 * on purpose: it runs the moment a signal arrives, before the sender exits.
 * `undefined` where there is no `/proc` (macOS, Windows).
 */
export function processSnapshot(proc = "/proc"): { total: number; processes: ProcessInfo[] } | undefined {
  let uptimeS: number;
  let entries: string[];
  try {
    uptimeS = Number(readFileSync(`${proc}/uptime`, "utf8").split(/\s+/)[0]);
    entries = readdirSync(proc).filter((name) => /^\d+$/.test(name));
  } catch {
    return undefined;
  }
  const processes: ProcessInfo[] = [];
  for (const entry of entries) {
    try {
      const stat = parseProcStat(readFileSync(`${proc}/${entry}/stat`, "utf8"));
      if (!stat) continue;
      const pid = Number(entry);
      // Kernel threads: kthreadd (2) and its children have no command line.
      if (pid === 2 || stat.ppid === 2) continue;
      const argv = readFileSync(`${proc}/${entry}/cmdline`, "utf8").replace(/\0+$/, "").split("\0");
      const command = argv.join(" ").trim() || `[${stat.name}]`;
      processes.push({
        pid,
        ppid: stat.ppid,
        pgid: stat.pgid,
        state: stat.state,
        ageS: Math.max(0, Math.round(uptimeS - stat.startTicks / CLOCK_TICKS)),
        rssMiB: Math.round((stat.rssPages * PAGE_BYTES) / (1024 * 1024)),
        command: oneLine(command, COMMAND_CHARS),
      });
    } catch {
      // It exited while we looked.
    }
  }
  const kept = processes
    .sort((a, b) => a.ageS - b.ageS || b.pid - a.pid)
    .slice(0, MAX_PROCESSES)
    .sort((a, b) => a.pid - b.pid);
  return { total: processes.length, processes: kept };
}

/** `ps`-like lines: pid, parent, group, state, age, memory and command. */
export function formatProcesses(processes: ProcessInfo[], self = process.pid): string[] {
  return processes.map(
    (p) =>
      `${p.pid} ppid=${p.ppid} pgid=${p.pgid} ${p.state} ${p.ageS}s ${p.rssMiB}MiB ${p.command}` +
      (p.pid === self ? "  <- this runner" : "")
  );
}

const label = (call: ToolCallRecord) => (call.input ? `${call.name}: ${call.input}` : call.name);

/**
 * The one line the user sees as the reason (the launcher reports the runner's
 * last stderr line): the signal and what the agent was doing.
 */
export function describeSignal(
  signal: string,
  running: ToolCallRecord[],
  recent: ToolCallRecord[],
  now = new Date()
): string {
  const base = `The runner was killed (${signal})`;
  const [first] = running;
  if (first) {
    const more = running.length > 1 ? ` (and ${running.length - 1} more tool calls)` : "";
    return oneLine(`${base} while the agent ran ${label(first)}${more}`, 290);
  }
  const last = recent.at(-1);
  if (last?.endedAt) {
    const ago = Math.max(0, Math.round((now.getTime() - Date.parse(last.endedAt)) / 1000));
    return oneLine(`${base}; no tool was running, the last one ended ${ago} s before: ${label(last)}`, 290);
  }
  return `${base}.`;
}

/**
 * The runner's process title (`process.title`, set first thing in index.ts).
 * On Linux it replaces both the process name and the whole command line in
 * `/proc`, which `ps`, `pgrep` and `pkill` read. Before, the runner was
 * `node …/runner/src/index.ts`, and an agent stopping this repository's
 * worker (`node src/index.ts`) with `pkill -f src/index.ts` ended its own run.
 */
export const RUNNER_TITLE = "apex-runner";

export const SIGNAL_HINT =
  "Apex never stops a runner with this signal, so it almost certainly came from " +
  "another process on its machine: usually a command the agent ran that matched the runner " +
  `too. The runner shows as \`${RUNNER_TITLE}\` in the process list, so look for a pattern matching that ` +
  "(`pkill -f runner`, `pkill -f apex`), a `kill` of its pid or `kill -- -1`: first in toolsRunning, then in " +
  "processes.";

export type SignalReport = {
  signal: NodeJS.Signals;
  /** The reason line, also the issue's message. */
  summary: string;
  details: Record<string, unknown>;
};

/** Everything known the moment `signal` arrived. */
export function signalReport(signal: NodeJS.Signals, activity: ToolActivity, proc?: string): SignalReport {
  const running = activity.running();
  const recent = activity.recent();
  const snapshot = processSnapshot(proc);
  return {
    signal,
    summary: describeSignal(signal, running, recent),
    details: {
      signal,
      runnerPid: process.pid,
      runnerUptimeS: Math.round(process.uptime()),
      hint: SIGNAL_HINT,
      toolsRunning: running,
      recentTools: recent,
      ...(snapshot && {
        processCount: snapshot.total,
        processes: formatProcesses(snapshot.processes),
      }),
    },
  };
}

/**
 * Catch the signals that would end the runner: log what was going on, report
 * it (at most `REPORT_TIMEOUT_MS`), then die of the same signal. A second
 * signal while reporting ends the runner at once. Returns the uninstaller.
 */
export function reportFatalSignals(options: {
  activity: ToolActivity;
  report: (report: SignalReport) => Promise<unknown>;
  log: (...args: unknown[]) => void;
  /** Ends the process; replaced in tests. */
  die?: (signal: NodeJS.Signals) => void;
}): () => void {
  // Windows has no real signals; its SIGINT/SIGHUP mean something else there.
  if (process.platform === "win32") return () => {};
  const die = options.die ?? dieOf;
  let handling = false;
  const uninstall = () => {
    for (const signal of REPORTED_SIGNALS) process.removeListener(signal, onSignal);
  };
  const finish = (signal: NodeJS.Signals, summary?: string) => {
    uninstall();
    // The launcher reports the last stderr line: make it the summary.
    if (summary) process.stderr.write(`${redactText(summary)}\n`);
    die(signal);
  };
  function onSignal(signal: NodeJS.Signals) {
    if (handling) return finish(signal);
    handling = true;
    let report: SignalReport;
    try {
      report = signalReport(signal, options.activity);
    } catch {
      return finish(signal);
    }
    try {
      options.log(report.summary);
      const lines = (report.details.processes as string[] | undefined) ?? [];
      if (lines.length) {
        options.log(`Processes when ${signal} arrived (pid, parent, group, state, age, memory, command):`);
        for (const line of lines) console.log(`  ${redactText(line)}`);
      }
    } catch {
      // Logging is best effort.
    }
    void Promise.race([
      Promise.resolve()
        .then(() => options.report(report))
        .catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, REPORT_TIMEOUT_MS).unref()),
    ]).finally(() => finish(signal, report.summary));
  }
  for (const signal of REPORTED_SIGNALS) process.on(signal, onSignal);
  return uninstall;
}

/**
 * Die of `signal`, as if no handler had been installed: with the listeners
 * gone, Node restores the default action. The exit code is the backstop; its
 * timer keeps the process alive until then.
 */
function dieOf(signal: NodeJS.Signals) {
  try {
    process.kill(process.pid, signal);
  } catch {
    // Can't signal ourselves: exit below.
  }
  setTimeout(() => process.exit(128 + (constants.signals[signal] ?? 15)), 500);
}
