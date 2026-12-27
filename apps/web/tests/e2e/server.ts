// Starts the built server, as `npm start` or the desktop app would: a process
// of its own on an empty data directory, with its worker and real runners.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../../..");
const entry = path.join(root, "apps/server/dist/index.js");

export type Mode = "server" | "local";

export type RunningServer = {
  url: string;
  mode: Mode;
  dataDir: string;
  /** What `local` mode's automatic sign-in asks for. */
  launchToken: string;
  /** Everything the process printed, for a failed test. */
  output: () => string;
  stop: () => Promise<void>;
};

/** Only what a process needs: a model credential of this machine must not reach a run. */
function environment(): NodeJS.ProcessEnv {
  const kept = ["PATH", "HOME", "LANG", "TMPDIR", "TEMP", "TMP", "SystemRoot"];
  return Object.fromEntries(kept.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
}

export async function startServer({
  mode = "server",
  env = {},
}: { mode?: Mode; env?: Record<string, string> } = {}): Promise<RunningServer> {
  for (const file of [entry, path.join(root, "apps/web/dist/index.html"), path.join(root, "packages/runner/dist/index.js")]) {
    if (!existsSync(file)) throw new Error(`${file} is missing. Run \`npm run build\` first.`);
  }
  const dataDir = await mkdtemp(path.join(tmpdir(), "apex-e2e-"));
  const launchToken = "e2e-launch-token";
  const child: ChildProcess = spawn(process.execPath, [entry], {
    env: {
      ...environment(),
      APEX_MODE: mode,
      APEX_DATA_DIR: dataDir,
      APEX_HOST: "127.0.0.1",
      APEX_PORT: "0",
      APEX_ENABLE_SCRIPTED_RUNTIME: "1",
      // The tests bring their own MCP and git servers, on this machine.
      APEX_CONNECTORS_ALLOW_PRIVATE: "1",
      APEX_GIT_ALLOWED_PROTOCOLS: "https,http",
      ...(mode === "local" && { APEX_LAUNCH_TOKEN: launchToken }),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  const url = await new Promise<string>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const ready = /^APEX_READY (.+)$/m.exec(output);
      if (ready) resolve((JSON.parse(ready[1]) as { url: string }).url);
    };
    child.stdout!.on("data", read);
    child.stderr!.on("data", read);
    child.once("exit", (code) => reject(new Error(`The server exited with ${code}:\n${output}`)));
    child.once("error", reject);
  });

  return {
    url,
    mode,
    dataDir,
    launchToken,
    output: () => output,
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
        await exited;
        clearTimeout(killer);
      }
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
