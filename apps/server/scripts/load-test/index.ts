// Load test: one server, several external workers, many runs at once that
// stream text and tool calls, and a few browsers that watch them. It checks
// that nothing is lost or repeated, and measures. Not part of `npm test`.
//
//   node apps/server/scripts/load-test/index.ts [--runner light|full]
//     [--workers 5] [--slots 8] [--runs 40] [--chunks 200] [--every 50]
//     [--tools 10] [--browsers 5]
//
// `full` starts the real runner for each run, about 200 MB each. `light`
// starts a small process with the real runner's HTTP client, so that the
// machine's CPU goes to the server.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    runner: { type: "string", default: "light" },
    workers: { type: "string", default: "5" },
    slots: { type: "string", default: "8" },
    runs: { type: "string", default: "40" },
    chunks: { type: "string", default: "200" },
    every: { type: "string", default: "50" },
    tools: { type: "string", default: "10" },
    browsers: { type: "string", default: "5" },
  },
});
const number = (name: Exclude<keyof typeof values, "runner">) => Number(values[name]);
const [workerCount, slots, runCount, chunks, every, tools, browsers] = (
  ["workers", "slots", "runs", "chunks", "every", "tools", "browsers"] as const
).map(number);

const here = import.meta.dirname;
const entry = path.join(here, "../../src/index.ts");
const root = mkdtempSync(path.join(tmpdir(), "apexbuild-load-"));
const data = path.join(root, "data");
const probeFile = path.join(root, "probe.json");
const children: ChildProcess[] = [];

const start = (args: string[], env: Record<string, string>) => {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, APEX_ENABLE_SCRIPTED_RUNTIME: "1", ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  child.once("exit", (code, signal) => {
    if (code || (signal && signal !== "SIGTERM")) console.error(`${args.at(-1)} ended: ${code ?? signal}`);
  });
  return child;
};
/** Resolves with the first match of `pattern` in the child's output. */
const printed = (child: ChildProcess, pattern: RegExp) =>
  new Promise<RegExpExecArray>((resolve, reject) => {
    let output = "";
    child.stdout!.on("data", (chunk) => {
      output += chunk;
      const match = pattern.exec(output);
      if (match) resolve(match);
      output = output.slice(-10_000);
    });
    child.once("exit", (code) => reject(new Error(`A process exited with ${code}: ${output.slice(-500)}`)));
  });
const stop = async (child: ChildProcess) => {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
};

const percentiles = (list: number[]) => {
  const sorted = [...list].sort((a, b) => a - b);
  const at = (p: number) => (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0).toFixed(1);
  return `p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, max ${at(1)} ms (${sorted.length})`;
};
/** CPU seconds a process has used (Linux). */
const cpuSeconds = (pid: number) => {
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
  return (Number(fields[11]) + Number(fields[12])) / 100;
};

/** What is wrong with a reply: every piece must be in it once, in order. */
function problems(run: number, text: string): string[] {
  const pieces = [...text.matchAll(/r(\d+):(\d+)@\d+/g)].map((match) => [Number(match[1]), Number(match[2])]);
  const found = pieces.map(([, piece]) => piece);
  const out: string[] = [];
  if (pieces.some(([owner]) => owner !== run)) out.push("text of another run");
  const missing = Array.from({ length: chunks }, (_, i) => i).filter((i) => !found.includes(i));
  if (missing.length) out.push(`${missing.length} pieces lost`);
  if (found.length > new Set(found).size) out.push(`${found.length - new Set(found).size} pieces repeated`);
  if (found.some((piece, i) => i > 0 && piece < found[i - 1])) out.push("pieces out of order");
  return out;
}

let failed = false;
try {
  const server = start(["--import", path.join(here, "probe.ts"), entry], {
    APEX_DATA_DIR: data,
    APEX_PORT: "0",
    APEX_HOST: "127.0.0.1",
    LOAD_PROBE_FILE: probeFile,
  });
  const { url } = JSON.parse((await printed(server, /^APEX_READY (.*)$/m))[1]) as { url: string };

  let cookie = "";
  const api = async (route: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${url}/api${route}`, {
      method,
      // No reuse: the server may close an idle connection just as we use it.
      headers: { "Content-Type": "application/json", Cookie: cookie, Connection: "close" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${route}: HTTP ${response.status} ${text}`);
    if (route === "/auth/register") cookie = response.headers.getSetCookie()[0].split(";")[0];
    return JSON.parse(text);
  };
  await api("/auth/register", { email: "load@example.com", password: "load-password-123", name: "Load" });
  const { workspace } = await api("/workspaces", { name: "Load" });
  const base = `/workspaces/${workspace.slug}`;
  await api(`${base}/agents`, {
    name: "Scripted",
    role: "manager",
    instructions: "Load test.",
    runtimes: [{ runtime: "scripted", model: "scripted" }],
  });

  // The load is for the workers below.
  await api("/workers/local/settings", { enabled: false }, "PATCH");
  for (let i = 0; i < workerCount; i++) {
    const { token } = await api("/workers", { name: `load-${i}` });
    // As processes on this machine: the default needs Docker.
    await api(`/workers/load-${i}/settings`, { runtime: "local", slots }, "PATCH");
    const worker = start([entry, "worker"], {
      APEX_SERVER_URL: url,
      APEX_WORKER_TOKEN: token,
      APEX_RUNNER_ENTRY: path.join(here, `runner-${values.runner}.ts`),
    });
    await printed(worker, /Connected\./);
  }

  const sessions: { id: string; run: number; watched: string; tools: Set<string>; seq: number }[] = [];
  for (let run = 0; run < runCount; run++) {
    const { session } = await api("/sessions", { workspace: workspace.slug, title: `Run ${run}` });
    sessions.push({ id: session.id, run, watched: "", tools: new Set(), seq: 0 });
  }

  // Each browser watches its share of the sessions, from before they start.
  const endToEnd: number[] = [];
  const fromCommit: number[] = [];
  let events = 0;
  let gaps = 0;
  const closing = new AbortController();
  const watch = async (session: (typeof sessions)[number]) => {
    const response = await fetch(`${url}/api/sessions/${session.id}/events?after=0`, {
      headers: { Cookie: cookie },
      signal: closing.signal,
    });
    let buffer = "";
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      const now = Date.now();
      buffer += chunk;
      const parts = buffer.split("\n\n");
      buffer = parts.pop()!;
      for (const part of parts) {
        const line = part.split("\n").find((text) => text.startsWith('data: {"'));
        if (!line) continue;
        const event = JSON.parse(line.slice(6));
        events++;
        if (event.seq !== session.seq + 1) gaps++;
        session.seq = event.seq;
        if (event.type === "text-delta") {
          session.watched += event.delta;
          fromCommit.push(now - Date.parse(event.at));
          for (const [, stamp] of event.delta.matchAll(/@(\d+)/g)) endToEnd.push(now - Number(stamp));
        }
        if (event.type === "tool-updated" && event.tool.state === "output-available") session.tools.add(event.tool.id);
      }
    }
  };
  const watched = browsers > 0 ? sessions : [];
  const streams = watched.map((session) => watch(session).catch(() => {}));
  await sleep(500);

  const cpuBefore = cpuSeconds(server.pid!);
  const startedAt = Date.now();
  await Promise.all(
    sessions.map(({ id, run }) => {
      const steps: unknown[] = [];
      for (let i = 0; i < chunks; i++) {
        steps.push({ reply: `r${run}:${i}@now some words of a reply. ` }, { sleep: every });
        if (tools && (i + 1) % Math.ceil(chunks / tools) === 0) steps.push({ tool: "list_agents", input: {} });
      }
      return api(`/sessions/${id}/runs`, { message: JSON.stringify(steps) });
    }),
  );
  const queuedMs = Date.now() - startedAt;

  const deadline = startedAt + 10 * 60_000;
  const done = new Map<string, { status: string; messages: { role: string; versions: string[] }[] }>();
  while (done.size < sessions.length && Date.now() < deadline) {
    await sleep(1_000);
    // Only sessions the streams have shown to be busy no longer: polling isn't part of the load.
    for (const { id } of sessions) {
      if (done.has(id)) continue;
      const { session } = await api(`/sessions/${id}`);
      if (session.activeRun && ["queued", "running"].includes(session.activeRun.status)) break;
      done.set(id, { status: (session.activeRun ?? session.lastRun)?.status ?? "unknown", messages: session.messages });
    }
  }
  const finishedAt = Date.now();
  const cpu = cpuSeconds(server.pid!) - cpuBefore;
  await sleep(500);
  const memory = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${server.pid}/status`, "utf8"))![1];
  const walMb = statSync(path.join(data, "apex.db-wal")).size / 2 ** 20;
  closing.abort();
  await Promise.all(streams);
  await Promise.all(children.slice(1).map(stop));
  await stop(server);

  const wrong: string[] = [];
  let completed = 0;
  for (const session of sessions) {
    const result = done.get(session.id);
    if (result?.status === "completed") completed++;
    else wrong.push(`run ${session.run}: ${result?.status ?? "not finished"}`);
    const text =
      result?.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.versions.at(-1))
        .join("") ?? "";
    for (const problem of problems(session.run, text)) wrong.push(`run ${session.run}, stored: ${problem}`);
    if (!watched.length) continue;
    for (const problem of problems(session.run, session.watched)) wrong.push(`run ${session.run}, watched: ${problem}`);
    if (session.tools.size !== tools)
      wrong.push(`run ${session.run}, watched: ${session.tools.size} of ${tools} tool calls`);
  }
  if (gaps) wrong.push(`${gaps} gaps in the event streams`);

  const db = new DatabaseSync(path.join(data, "apex.db"), { readOnly: true });
  const rows = db
    .prepare(
      "select worker_id, dispatch_attempts, claimed_at - created_at as claim, finished_at - created_at as took from runs",
    )
    .all() as { worker_id: string; dispatch_attempts: number; claim: number; took: number }[];
  db.close();
  const again = rows.filter((row) => row.dispatch_attempts !== 1).length;
  if (again) wrong.push(`${again} runs were claimed more than once`);

  const probe = JSON.parse(readFileSync(probeFile, "utf8")) as {
    transactions: [number, number, number][];
    statements: { sql: string; count: number; ms: number; max: number }[];
    loop: { p50: number; p95: number; max: number };
  };
  const during = probe.transactions.filter(([at]) => at >= startedAt && at <= finishedAt);
  const seconds = (finishedAt - startedAt) / 1000;
  const held = during.reduce((sum, [, , ms]) => sum + ms, 0);
  const perWorker = Object.values(Object.groupBy(rows, (row) => row.worker_id)).map((list) => list!.length);

  console.log(`
${runCount} runs (${values.runner} runner), ${workerCount} workers × ${slots} slots, ${watched.length} event streams of ${browsers} browsers
each run: ${chunks} pieces of text, one every ${every} ms, and ${tools} tool calls

finished            ${completed} of ${runCount} in ${seconds.toFixed(1)} s (all queued in ${queuedMs} ms), per worker ${perWorker.join("/")}
wrong               ${wrong.length ? `\n  ${wrong.join("\n  ")}` : "nothing lost, repeated or out of order"}
claim latency       ${percentiles(rows.map((row) => row.claim))}
event latency       ${percentiles(endToEnd)}  agent to browser
  from the commit   ${percentiles(fromCommit)}  database to browser
events delivered    ${events} (${Math.round(events / seconds)}/s)
write transactions  ${during.length} (${Math.round(during.length / seconds)}/s), the lock was held ${((held / (seconds * 1000)) * 100).toFixed(0)} % of the time
  waited for lock   ${percentiles(during.map(([, waited]) => waited))}
  held it           ${percentiles(during.map(([, , ms]) => ms))}
server CPU          ${((cpu / seconds) * 100).toFixed(0)} % of one core (${cpu.toFixed(1)} s), ${Math.round(Number(memory) / 1024)} MB; the write-ahead log grew to ${walMb.toFixed(1)} MB
event loop delay    p50 ${probe.loop.p50.toFixed(1)} ms, p95 ${probe.loop.p95.toFixed(1)} ms, max ${probe.loop.max.toFixed(1)} ms (10 ms is idle)

most time in SQLite:`);
  for (const { sql, count, ms, max } of probe.statements.slice(0, 8)) {
    console.log(
      `  ${ms.toFixed(0).padStart(6)} ms, max ${max.toFixed(0).padStart(5)} ms  ${String(count).padStart(7)} ×  ${sql.replace(/\s+/g, " ").slice(0, 130)}`,
    );
  }
  failed = wrong.length > 0;
} finally {
  for (const child of children) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(failed ? 1 : 0);
