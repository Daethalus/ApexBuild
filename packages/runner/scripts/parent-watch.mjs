// The worker that started the runner may be killed outright (the server too,
// as the worker runs inside it). The runner is in a process group of its own,
// so nothing would end it or its agent: it ends them itself. Only for a runner
// the provider started, which is the case where the token comes on stdin; this
// must run before the runner takes that variable out of its environment.
import { execFileSync } from "node:child_process";

const CHECK_MS = 2_000;

if (process.env.APEX_RUN_TOKEN_STDIN === "1") {
  const parent = process.ppid;
  setInterval(() => {
    try {
      // POSIX gives an orphan a new parent; Windows keeps the dead one's id.
      if (process.ppid === parent) return void process.kill(parent, 0);
    } catch (error) {
      if (error.code === "EPERM") return;
    }
    console.error("The process that started this runner is gone; stopping.");
    stopTree();
  }, CHECK_MS).unref();
}

/** This process and everything it started. */
function stopTree() {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(process.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      // Agent commands may lead groups of their own.
      for (const pid of descendants(process.pid)) kill(pid);
      // The whole group, this process with it.
      process.kill(-process.pid, "SIGKILL");
    }
  } catch {
    // Not a group leader, or taskkill is missing.
  }
  process.exit(1);
}

function descendants(root) {
  const table = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2000 })
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const under = (pid) => table.filter(([, ppid]) => ppid === pid).flatMap(([child]) => [child, ...under(child)]);
  return under(root);
}

function kill(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}
