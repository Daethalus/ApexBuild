// Apps started from the Dock or a Linux launcher get a minimal PATH. Ask the
// user's login shell for theirs, so agents find git, node and other tools.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

const START = "__APEX_ENV_START__";
const END = "__APEX_ENV_END__";

/** `PATH` out of the shell's output; anything its startup files print is ignored. */
export function parseShellPath(output: string): string | null {
  const start = output.indexOf(START);
  const end = output.indexOf(END, start);
  if (start < 0 || end < 0) return null;
  const line = output
    .slice(start + START.length, end)
    .split("\n")
    .find((l) => l.startsWith("PATH="));
  return line?.slice("PATH=".length).trim() || null;
}

/** `first`'s directories, then those of `second` it lacks. */
export function mergePaths(first: string, second: string, delimiter: string = path.delimiter): string {
  return [...new Set([...first.split(delimiter), ...second.split(delimiter)].filter(Boolean))].join(delimiter);
}

/** Where tools usually are, when the shell can't say. */
export function fallbackPath(home = homedir()): string {
  return [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    `${home}/.local/bin`,
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    "/snap/bin",
  ].join(":");
}

/** Null when the shell fails or takes longer than `timeoutMs`. */
export function readShellPath(shell: string, timeoutMs = 5000, env = process.env): Promise<string | null> {
  return new Promise((resolve) => {
    let output = "";
    // `env` rather than `$PATH`: fish prints its list with spaces.
    const child = spawn(shell, ["-ilc", `echo ${START}; /usr/bin/env; echo ${END}`], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
      // No controlling terminal for the interactive shell to take over.
      detached: true,
    });
    const done = (result: string | null) => {
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Gone already.
      }
      child.stdout?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(parseShellPath(output)), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.includes(END)) done(parseShellPath(output));
    });
    child.on("error", () => done(null));
    child.on("close", () => done(parseShellPath(output)));
  });
}

/** The PATH to give the server. */
export async function userPath(env = process.env, platform = process.platform, timeoutMs = 5000): Promise<string> {
  const current = env.PATH ?? "";
  // Windows gives every program the user's PATH.
  if (platform === "win32") return current;
  const shell = env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const found = await readShellPath(shell, timeoutMs, env);
  return found ? mergePaths(found, current, ":") : mergePaths(current, fallbackPath(), ":");
}

/** The environment of the local server (docs/architecture.md §5.1). */
export function serverEnv(
  base: NodeJS.ProcessEnv,
  values: {
    path: string;
    dataDir: string;
    port: number;
    token: string;
    webDir: string;
    runnerEntry?: string;
    /** Where the agent runtimes' files are (`agentEnv`); only a packaged app says. */
    agentEnv?: Record<string, string>;
    testEnv?: Record<string, string>;
  },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    // Settings meant for another ApexBuild, or for Electron itself, don't apply.
    if (/^(APEX_|ELECTRON_|NODE_OPTIONS$|PATH$)/i.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    ...values.agentEnv,
    ...values.testEnv,
    PATH: values.path,
    ELECTRON_RUN_AS_NODE: "1",
    APEX_MODE: "local",
    APEX_DATA_DIR: values.dataDir,
    APEX_PORT: String(values.port),
    APEX_LAUNCH_TOKEN: values.token,
    APEX_WEB_DIR: values.webDir,
    ...(values.runnerEntry ? { APEX_RUNNER_ENTRY: values.runnerEntry } : {}),
  };
}

/**
 * Tests only: what `test-env.json` in the app's resources adds to the server's
 * environment. Inherited `APEX_*` variables are dropped, and a test drives the
 * packaged app as it ships. Only the names listed here are taken, and whoever
 * can write that file can replace the app's code anyway.
 */
export function testEnv(text: string): Record<string, string> {
  const allowed = ["APEX_ENABLE_SCRIPTED_RUNTIME"];
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    return Object.fromEntries(
      allowed.filter((name) => typeof raw?.[name] === "string").map((name) => [name, raw[name] as string]),
    );
  } catch {
    return {};
  }
}
