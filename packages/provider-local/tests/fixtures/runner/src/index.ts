// A fake runner for the provider tests. It reads its run token from stdin,
// writes what it saw (cwd, environment, arguments) to `APEX_FAKE_RUNNER_OUT`,
// then behaves as `APEX_FAKE_RUNNER_MODE` says:
//
//   exit   exit with status 0
//   fail   one stderr line, then exit with status 3
//   sleep  stay alive until killed
//   child  spawn a sleeping child, report its PID, then sleep
//
// The provider contract tests (provider/src/testing.ts) use this shape.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const token = Buffer.concat(chunks).toString("utf8").trim();

const mode = process.env.APEX_FAKE_RUNNER_MODE ?? "exit";
let childPid: number | undefined;
if (mode === "child") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  childPid = child.pid;
  child.unref();
}

const out = process.env.APEX_FAKE_RUNNER_OUT;
if (out) {
  writeFileSync(
    out,
    JSON.stringify({
      cwd: process.cwd(),
      env: process.env,
      argv: process.argv.slice(1),
      token,
      childPid,
    })
  );
}

if (mode === "fail") {
  console.error("fake runner failed");
  process.exit(3);
}
if (mode === "sleep" || mode === "child") {
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
