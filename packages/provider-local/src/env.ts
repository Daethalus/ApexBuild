// The runner allowlist: the server's environment is not inherited. A runner
// gets the few variables a process needs to work, the agent runtimes' model
// credentials and runner settings, the run's own directory settings and
// `SandboxSpec.env`.
import path from "node:path";

import { nodeEnv } from "@apex/agent/node";
import { MODEL_CREDENTIAL_ENV } from "@apex/protocol/model-secrets";

/**
 * Variables passed from the server's environment when they are set. Shell
 * basics, proxy settings, the Windows system paths Node and the agents need,
 * and the switches that only make sense for a local development sandbox.
 */
export const ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramData",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "CLAUDE_CODE_GIT_BASH_PATH",
  // The runner's own settings: guarded shell domains, and extra git protocols
  // for tests.
  "APEX_SHELL_ALLOWED_DOMAINS",
  "APEX_GIT_ALLOWED_PROTOCOLS",
  // Where the agent runtimes' files are when they aren't in `node_modules`
  // next to the runner, as in the packaged desktop app.
  "APEX_CLAUDE_PATH",
  "APEX_CODEX_PATH",
  "PI_PACKAGE_DIR",
  // Integration tests run a deterministic runtime.
  "APEX_ENABLE_SCRIPTED_RUNTIME",
];

/**
 * A copy of the server's environment limited to the allowlist and the model
 * credentials. On Windows names match case-insensitively.
 */
export function allowlistedEnv(
  workerEnv: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const byName = new Map<string, string>();
  for (const [name, value] of Object.entries(workerEnv)) {
    if (value === undefined) continue;
    byName.set(process.platform === "win32" ? name.toLowerCase() : name, value);
  }
  const env: Record<string, string> = {};
  for (const name of [...ENV_ALLOWLIST, ...MODEL_CREDENTIAL_ENV]) {
    const value = byName.get(process.platform === "win32" ? name.toLowerCase() : name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export type RunnerEnvOptions = {
  /** The server's environment, the allowlist source. */
  workerEnv: Readonly<Record<string, string | undefined>>;
  /** The run's temp directory. */
  tmpDir: string;
  /** The agent's working directory. */
  workdir: string;
  /** Paths guarded mode must keep the agent from reading. */
  denyRead: readonly string[];
  /** `SandboxSpec.env` (the backend URL, the run id). */
  specEnv: Readonly<Record<string, string>>;
  /** The runner is started with Electron's binary, which must act as Node. */
  electron: boolean;
};

/**
 * Everything the runner and the agents it starts see: the allowlist, the
 * sandbox's temp directory, its working directory, the guarded-mode deny list
 * and the spec. The run token is not here; it goes on stdin.
 */
export function runnerEnv(options: RunnerEnvOptions): Record<string, string> {
  const env = allowlistedEnv(options.workerEnv);
  env.TMP = options.tmpDir;
  env.TEMP = options.tmpDir;
  env.TMPDIR = options.tmpDir;
  env.APEX_AGENT_WORKDIR = options.workdir;
  if (options.denyRead.length) {
    env.APEX_DENY_READ = [...new Set(options.denyRead)].join(path.delimiter);
  }
  // Guarded mode hides these from shell commands: every model credential,
  // also one the runner sets later from the workspace's model secrets.
  env.APEX_CREDENTIAL_ENV = MODEL_CREDENTIAL_ENV.join(",");
  Object.assign(env, options.specEnv);
  env.APEX_RUN_TOKEN_STDIN = "1";
  // The runner takes it out of its environment again, before any agent starts.
  Object.assign(env, nodeEnv(options.electron));
  return env;
}
