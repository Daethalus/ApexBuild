// Starts the runner in the box. The helper starts this with `exec` and writes
// one line of JSON to its stdin: { command, cwd, home, tmp, env, token }. That
// way neither the token nor a credential is in an argument, in the environment
// of the box or in BoxLite's logs.
//
// It answers with one JSON object per line on stdout:
//   {"started":true}  {"stream":"stdout","text":"…"}  {"exit":{…}}  {"error":"…"}
// The runner's output is always inside such a line, so it can't pass for one.
//
// Plain JavaScript without dependencies: it runs with the Node that was mounted.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// A box whose token never comes must not wait for its deadline.
const INPUT_TIMEOUT_MS = 30_000;

const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** How many processes the guest's kernel has killed for want of memory. */
function oomKills() {
  try {
    return Number(/^oom_kill (\d+)$/m.exec(readFileSync("/proc/vmstat", "utf8"))?.[1] ?? 0);
  } catch {
    return 0;
  }
}

function readInput() {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("The run's data didn't arrive.")), INPUT_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      process.stdin.pause();
      // Not the text in an error: it holds the token.
      try {
        resolve(JSON.parse(text.slice(0, end)));
      } catch {
        reject(new Error("The run's data was damaged."));
      }
    });
    process.stdin.on("end", () => reject(new Error("The run's data was cut short.")));
    process.stdin.on("error", () => reject(new Error("The run's data couldn't be read.")));
  });
}

try {
  const input = await readInput();
  const [file, ...args] = input.command;
  for (const directory of [input.cwd, input.home, input.tmp]) mkdirSync(directory, { recursive: true });

  const before = oomKills();
  const child = spawn(file, args, {
    cwd: input.cwd,
    // On top of the image's own, which has its PATH.
    env: { ...process.env, ...input.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  for (const stream of ["stdout", "stderr"]) {
    child[stream].setEncoding("utf8").on("data", (text) => say({ stream, text }));
  }
  child.stdin.on("error", () => {});
  child.stdin.end(input.token);
  child.on("error", (error) => {
    say({ error: `The runner couldn't be started: ${error.message}` });
    process.exitCode = 1;
  });
  child.on("spawn", () => {
    // After the start, or the runner would inherit it.
    try {
      writeFileSync("/proc/self/oom_score_adj", "-1000");
    } catch {
      // Then it is a candidate like the others.
    }
    say({ started: true });
  });
  // Not `close`: a program the agent left behind may hold the pipes for ever.
  child.on("exit", (code, signal) => {
    // What a program mapped into memory only reaches the session's directory
    // now, and the box is ended right after this. Not every image has it.
    spawnSync("sync", ["-f", input.cwd], { stdio: "ignore", timeout: 10_000 });
    // A moment for the last output that is still in the pipes.
    setTimeout(() => {
      say({ exit: { code, signal, oom: oomKills() > before } });
      process.stdout.write("", () => process.exit(0));
    }, 100);
  });
} catch (error) {
  say({ error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
