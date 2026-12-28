// The runner renames itself (src/index.ts, `RUNNER_TITLE`) so that a command
// the agent runs to stop something else, e.g. `pkill -f src/index.ts` for this
// repository's worker, can't match it. `pkill` and `pgrep` read /proc, so this test does too.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { RUNNER_TITLE } from "../src/signals.ts";

const RUNNER_DIR = fileURLToPath(new URL("..", import.meta.url));

/** What `pkill -f` matches: the command line, its arguments joined by spaces. */
function commandLine(pid: number): string {
  return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+$/, "").split("\0").join(" ").trim();
}

test("the runner's command line and name are its title, not node …/src/index.ts", {
  skip: process.platform !== "linux" && "needs /proc",
}, async () => {
  // Waiting for its token on stdin: started, renamed, and nothing sent yet.
  const runner = spawn(process.execPath, ["src/index.ts"], {
    cwd: RUNNER_DIR,
    env: {
      PATH: process.env.PATH,
      APEX_BACKEND_URL: "http://127.0.0.1:9",
      APEX_RUN_ID: "run-title-test",
      APEX_RUN_TOKEN_STDIN: "1",
    },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  runner.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = once(runner, "exit");
  try {
    const pid = runner.pid;
    assert.ok(pid);
    const deadline = Date.now() + 20_000;
    let line = commandLine(pid);
    while (line !== RUNNER_TITLE && Date.now() < deadline) {
      await sleep(50);
      line = commandLine(pid);
    }
    assert.equal(line, RUNNER_TITLE);
    assert.doesNotMatch(line, /src\/index\.ts|node/);
    // Without -f, pgrep and pkill match the name instead.
    assert.equal(readFileSync(`/proc/${pid}/comm`, "utf8").trim(), RUNNER_TITLE);
  } finally {
    // No token: the runner gives up by itself.
    runner.stdin.end();
  }
  const [code] = await exited;
  assert.equal(code, 1);
  assert.match(stderr, /No run token on stdin\./);
});
