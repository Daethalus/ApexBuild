// A runner for the tests: reads its token from stdin, writes down what it saw,
// then does what APEX_FAKE_RUNNER_MODE says. The shape is the provider
// contract's (packages/provider/src/testing.ts), with three modes more:
//   work    adds a line to `notes.txt` in its working directory, prints it, exits
//   flood   prints 2 MB, exits
//   killed  ends itself with SIGKILL
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

let token = "";
for await (const chunk of process.stdin) token += chunk;
const mode = process.env.APEX_FAKE_RUNNER_MODE ?? "exit";
let childPid: number | undefined;
if (mode === "child") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  childPid = child.pid;
}
if (process.env.APEX_FAKE_RUNNER_OUT) {
  const seen = { cwd: process.cwd(), env: process.env, argv: process.argv.slice(1), token: token.trim(), childPid };
  writeFileSync(process.env.APEX_FAKE_RUNNER_OUT, JSON.stringify(seen));
}
if (mode === "sleep" || mode === "child") setInterval(() => {}, 1_000);
else if (mode === "fail") {
  console.error("fake runner failed");
  process.exitCode = 3;
} else if (mode === "work") {
  appendFileSync("notes.txt", `${process.env.APEX_RUN_ID}\n`);
  console.log(readFileSync("notes.txt", "utf8").trim().replaceAll("\n", ","));
} else if (mode === "flood") {
  // With a character of three bytes, so that pieces are cut inside of one.
  for (let i = 0; i < 2_000; i++) console.log(`${i} ${"─".repeat(330)}`);
} else if (mode === "killed") process.kill(process.pid, "SIGKILL");
