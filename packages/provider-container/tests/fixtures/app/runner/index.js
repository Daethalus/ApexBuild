// A stand-in for the runner, also used in real containers (real.test.ts). It
// writes what it saw to ./seen.json, then does what APEX_FAKE_MODE says.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

let token = "";
for await (const chunk of process.stdin) token += chunk;
const mode = process.env.APEX_FAKE_MODE ?? "exit";
const before = existsSync("count") ? Number(readFileSync("count", "utf8")) : 0;
writeFileSync("count", String(before + 1));
writeFileSync("seen.json", JSON.stringify({ cwd: process.cwd(), env: process.env, token }));
console.log(`run ${before + 1}`);

if (mode === "fail") {
  console.error("Fatal: the fake runner failed");
  process.exit(3);
}
if (mode === "relay") {
  for (const path of ["/api/runner/hello", "/api/workers"]) {
    const response = await fetch(process.env.APEX_BACKEND_URL + path, { headers: { Authorization: `Bearer ${token}` } });
    console.log(`${path} ${response.status} ${await response.text()}`);
  }
}
if (mode === "memory") {
  const kept = [];
  for (;;) kept.push(Buffer.alloc(16 * 1024 * 1024, 1));
}
if (mode === "sleep") setInterval(() => {}, 1_000);
else process.exit(0);
