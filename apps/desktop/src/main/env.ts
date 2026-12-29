// Apps started from the Dock or a Linux launcher get a minimal environment. Ask
// the user's login shell for theirs, so agents find git, node and other tools, and
// the worker finds the user's Docker or Podman.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

const START = "__APEX_ENV_START__";
const END = "__APEX_ENV_END__";

/**
 * What else people set in their shell that says where their engine and its
 * sign-ins are, and which image ApexBuild takes (docs/deploy.md, "Build the image
 * yourself"). `APEX_IMAGE` is the one `APEX_*` variable the app passes on.
 */
const ENGINE_VARIABLES = [
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "CONTAINER_HOST",
  "CONTAINER_CONNECTION",
  "XDG_RUNTIME_DIR",
  "APEX_IMAGE",
];

/** `PATH` and the engine's variables out of the shell's output; anything its startup files print is ignored. */
export function parseShellEnv(output: string): Record<string, string> | null {
  const start = output.indexOf(START);
  const end = output.indexOf(END, start);
  if (start < 0 || end < 0) return null;
  const found: Record<string, string> = {};
  for (const line of output.slice(start + START.length, end).split("\n")) {
    const [, name, value] = /^(\w+)=(.*)$/.exec(line.trim()) ?? [];
    if (name && value && (name === "PATH" || ENGINE_VARIABLES.includes(name))) found[name] = value;
  }
  return found.PATH ? found : null;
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

/**
 * Where the installers of Docker and Podman put their commands and Docker's
 * sign-in helpers. Searched last: an app that was running, or a shell that was
 * set up, before Docker was installed doesn't know them.
 */
export function enginePaths(platform: string = process.platform, env = process.env, home = homedir()): string[] {
  if (platform === "win32") {
    const programs = env.ProgramFiles ?? "C:\\Program Files";
    return [
      `${programs}\\Docker\\Docker\\resources\\bin`,
      `${programs}\\RedHat\\Podman`,
      ...(env.LOCALAPPDATA ? [`${env.LOCALAPPDATA}\\Programs\\Podman`] : []),
    ];
  }
  if (platform === "darwin") {
    return ["/usr/local/bin", "/opt/homebrew/bin", `${home}/.docker/bin`, "/Applications/Docker.app/Contents/Resources/bin", "/opt/podman/bin"];
  }
  // `~/bin`: Docker's script for a rootless engine.
  return ["/usr/local/bin", "/usr/bin", "/snap/bin", `${home}/bin`];
}

/** Null when the shell fails or takes longer than `timeoutMs`. */
export function readShellEnv(shell: string, timeoutMs = 5000, env = process.env): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    let output = "";
    // `env` rather than `$PATH`: fish prints its list with spaces.
    const child = spawn(shell, ["-ilc", `echo ${START}; /usr/bin/env; echo ${END}`], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
      // No controlling terminal for the interactive shell to take over.
      detached: true,
    });
    const done = (result: Record<string, string> | null) => {
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Gone already.
      }
      child.stdout?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(parseShellEnv(output)), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.includes(END)) done(parseShellEnv(output));
    });
    child.on("error", () => done(null));
    child.on("close", () => done(parseShellEnv(output)));
  });
}

/** `PATH` and the engine's variables for the server. What the app itself was started with counts before the shell's. */
export async function userEnv(env = process.env, platform: string = process.platform, timeoutMs = 5000): Promise<Record<string, string>> {
  // Windows gives every program the user's variables.
  const windows = platform === "win32";
  const shell = env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const found = windows ? null : await readShellEnv(shell, timeoutMs, env);
  const delimiter = windows ? ";" : ":";
  const current = env.PATH ?? "";
  const searched = windows ? current : found ? mergePaths(found.PATH!, current, ":") : mergePaths(current, fallbackPath(), ":");
  const result: Record<string, string> = { PATH: mergePaths(searched, enginePaths(platform, env).join(delimiter), delimiter) };
  for (const name of ENGINE_VARIABLES) {
    const value = env[name] ?? found?.[name];
    if (value) result[name] = value;
  }
  return result;
}

/** The environment of the local server (docs/architecture.md §5.1). */
export function serverEnv(
  base: NodeJS.ProcessEnv,
  values: {
    /** `userEnv`: `PATH` and what the engine's client needs. */
    user: Record<string, string>;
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
    ...values.user,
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
