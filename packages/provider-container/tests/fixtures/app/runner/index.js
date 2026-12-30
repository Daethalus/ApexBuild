// A stand-in for the runner, also used in real containers (real.test.ts). It
// writes what it saw to ./seen.json, then does what APEX_FAKE_MODE says.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";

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
if (mode === "takeover") {
  // A hostile agent: puts its own socket in the place of the relay's, which all runs share.
  for (const act of [() => unlinkSync("/run/apex/relay.sock"), () => writeFileSync("/run/apex/x", ""), () => writeFileSync("/opt/apex/x", "")]) {
    try {
      act();
      console.log("possible");
    } catch (error) {
      console.log(`refused ${error.code}`);
    }
  }
}
if (mode === "copies") {
  const copies = process.env.APEX_REPOSITORY_COPIES;
  console.log(`got ${existsSync(copies) ? readdirSync(copies).sort().join(" ") : "none"}`);
  const [url, id] = process.env.APEX_FAKE_CLONE.split(" ");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  if (!existsSync("clone")) git("clone", "--quiet", "--filter=blob:none", "--reference", `${copies}/${id}/repository.git`, url, "clone");
  console.log(`borrowed: ${git("-C", "clone", "count-objects")}, ${git("-C", "clone", "status", "--porcelain") || "clean"}, ${git("-C", "clone", "rev-list", "--count", "HEAD")} commits`);
  try {
    writeFileSync(`${copies}/${id}/x`, "");
    console.log("possible");
  } catch (error) {
    console.log(`refused ${error.code}`);
  }
}
if (mode === "prepared") {
  const ready = process.env.APEX_PREPARED_WORKSPACE;
  for (const name of readdirSync(ready)) console.log(`ready: ${name}, made ${statSync(`${ready}/${name}/output`).mtime.toISOString()}`);
}
if (mode === "memory") {
  const kept = [];
  for (;;) kept.push(Buffer.alloc(16 * 1024 * 1024, 1));
}
if (mode === "sleep") setInterval(() => {}, 1_000);
else process.exit(0);
