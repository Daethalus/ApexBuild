// In the packaged desktop app the runner is Electron's binary acting as Node
// because of ELECTRON_RUN_AS_NODE. No command an agent starts may inherit it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

test("the runner drops ELECTRON_RUN_AS_NODE before it does anything else", async () => {
  // Prints what a child process would inherit when the runner ends, which it
  // does at its first step: there is no token on stdin.
  const report = "process.on('exit', () => console.log('ENV ' + JSON.stringify(process.env)))";
  const runner = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(report)}`, "src/index.ts"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        PATH: process.env.PATH,
        APEX_BACKEND_URL: "http://127.0.0.1:9",
        APEX_RUN_ID: "run-electron-test",
        APEX_RUN_TOKEN_STDIN: "1",
        ELECTRON_RUN_AS_NODE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  const [stdout, stderr] = await Promise.all([text(runner.stdout), text(runner.stderr)]);
  assert.match(stderr, /No run token on stdin\./);
  const env = JSON.parse(/^ENV (.*)$/m.exec(stdout)?.[1] ?? "null") as Record<string, string>;
  assert.equal(env.APEX_RUN_ID, "run-electron-test");
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});
