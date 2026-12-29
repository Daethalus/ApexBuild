// Runs in a real box for tests/real.test.ts, in the place of the runner. Prints
// one line of JSON about what it found.
import { execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { appendFileSync, chownSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { release, totalmem } from "node:os";

let token = "";
for await (const chunk of process.stdin) token += chunk;
const { APEX_BACKEND_URL: backend, TEST_MODE: mode, TEST_TARGETS: targets = "" } = process.env;

/** Any answer at all counts as reached. */
const reach = (url) => fetch(url, { signal: AbortSignal.timeout(8_000), redirect: "manual" }).then((answer) => answer.status, () => null);
const attempt = (work) => {
  try {
    return work() ?? true;
  } catch (error) {
    return error.code ?? error.message;
  }
};
const say = (value) => console.log(JSON.stringify(value));

if (mode === "report") {
  appendFileSync("notes.txt", `${process.env.APEX_RUN_ID}\n`);
  if (!existsSync("run.sh")) writeFileSync("run.sh", "#!/bin/sh\necho ran\n", { mode: 0o755 });
  say({
    kernel: release(),
    memoryMib: Math.round(totalmem() / 2 ** 20),
    uid: process.getuid(),
    cwd: process.cwd(),
    tokenLength: token.trim().length,
    tokenInEnvironment: Object.values(process.env).some((value) => value.includes(token.trim())),
    notes: readFileSync("notes.txt", "utf8").trim().split("\n"),
    script: attempt(() => execFileSync("./run.sh", { encoding: "utf8" }).trim()),
    modeKept: (statSync("run.sh").mode & 0o777).toString(8),
    // Expected to fail (docs/runtimes.md §6). Here to notice when it doesn't.
    chown: attempt(() => chownSync("notes.txt", 1000, 1000)),
    runtimeWritable: attempt(() => writeFileSync("/opt/apex/current/x", "")),
    // A company's own certificates come along.
    certificates: attempt(() => readFileSync(process.env.NODE_EXTRA_CA_CERTS, "utf8").trim()),
    relay: await reach(`${backend}/api/runner/runs/r1`),
    relayOther: await reach(`${backend}/api/sessions`),
    internet: await reach("http://1.1.1.1/"),
    dns: await lookup("example.com").then(() => true, () => false),
    blocked: Object.fromEntries(await Promise.all(targets.split(" ").filter(Boolean).map(async (target) => [target, await reach(target)]))),
  });
} else if (mode === "copies") {
  const copies = process.env.APEX_REPOSITORY_COPIES;
  const [url, id] = targets.split(" ");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  if (!existsSync("clone")) git("clone", "--quiet", "--filter=blob:none", "--reference", `${copies}/${id}/repository.git`, url, "clone");
  // Root in the box, so it may try to make them writable.
  attempt(() => execFileSync("mount", ["-o", "remount,rw", "/opt/apex"], { stdio: "ignore" }));
  say({
    copies: readdirSync(copies).sort(),
    objects: git("-C", "clone", "count-objects"),
    status: git("-C", "clone", "status", "--porcelain"),
    commits: Number(git("-C", "clone", "rev-list", "--count", "HEAD")),
    writable: [`${copies}/${id}/x`, "/opt/apex/current/x", "/opt/apex/box/launch.mjs"].filter((file) => attempt(() => appendFileSync(file, "")) === true),
  });
} else if (mode === "many-files") {
  const errors = {};
  let used = 0;
  for (let folder = 0; folder < 100; folder++) {
    const failed = attempt(() => mkdirSync(`many/${folder}`, { recursive: true }));
    for (let file = 0; file < Number(targets) / 100; file++) {
      const name = `many/${folder}/${file}`;
      const result = attempt(() => (writeFileSync(name, "x"), readFileSync(name, "utf8") === "x"));
      if (result === true) used++;
      else errors[result] = (errors[result] ?? 0) + 1;
    }
    if (typeof failed === "string" && failed.startsWith("E")) errors[failed] = (errors[failed] ?? 0) + 1;
  }
  say({ used, errors });
} else if (mode === "sleep") {
  say({ sleeping: true });
  setInterval(() => {}, 1_000);
} else if (mode === "memory") {
  const held = [];
  for (;;) held.push(Buffer.alloc(64 * 1024 * 1024, 1));
}
