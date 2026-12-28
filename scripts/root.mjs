// The root `build` and `dev` commands. `npm run … --workspaces` runs one
// workspace after another in directory order, and fails on a missing one.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
// npm's own script, run with this Node: `npm` is a .cmd file on Windows.
const npm = process.env.npm_execpath;
const present = (workspaces) => workspaces.filter((directory) => existsSync(path.join(root, directory, "package.json")));
const script = (name, directory) => [npm, "run", name, "-w", directory, "--if-present"];

function build() {
  // Not the desktop app: its build is a step of its own `package` and `dev`.
  for (const directory of present(["packages/runner", "apps/web", "apps/server"])) {
    try {
      execFileSync(process.execPath, script("build", directory), { cwd: root, stdio: "inherit" });
    } catch (error) {
      process.exit(error.status ?? 1);
    }
  }
}

/** The server and the web app side by side; when one stops, so does the other. */
function dev() {
  const windows = process.platform === "win32";
  const children = present(["apps/server", "apps/web"]).map((directory) =>
    // A process group each, so that everything they started can be stopped.
    spawn(process.execPath, script("dev", directory), { cwd: root, stdio: ["ignore", "inherit", "inherit"], detached: !windows }),
  );
  if (!children.length) {
    console.error("Nothing to run: there is no apps/server or apps/web.");
    process.exit(1);
  }
  const stop = () => {
    for (const child of children) {
      try {
        if (windows) execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        else process.kill(-child.pid, "SIGTERM");
      } catch {
        // Gone already.
      }
    }
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
  for (const child of children) {
    child.on("exit", (code) => {
      process.exitCode ||= code ?? 0;
      stop();
    });
  }
}

const command = { build, dev }[process.argv[2]];
if (!command) throw new Error("Usage: node scripts/root.mjs build|dev");
command();
