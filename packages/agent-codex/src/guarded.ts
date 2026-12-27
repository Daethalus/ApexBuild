// Guarded mode (`workdir` confinement) for Codex: its own OS sandbox, set up
// with a permission profile in the run's config.toml. Everything Codex does on
// the machine (shell commands, patches, reading images) goes through that
// sandbox: Seatbelt on macOS, bubblewrap and seccomp on Linux.
//
// The profile gives a command:
// - writes in the working directory and a temp folder of its own, nowhere else;
// - no reads of the home directory, the paths in `APEX_DENY_READ` or the run's
//   CODEX_HOME, which holds the model credentials;
// - an environment without credentials, whose HOME is that temp folder;
// - no network but the allowed sites, through Codex's own proxy, which also
//   refuses names that resolve to private addresses.
//
// Written against Codex 0.179; the tests try to break out of the real thing.
import { execFile } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";

import { credentialEnvNames, deniedReadPaths, shellAllowedDomains } from "@apex/agent/confine";

export const PROFILE = "apex";

/** How long the sandbox may take to prove itself before the run is refused. */
const PROBE_TIMEOUT_MS = 30_000;

export type Guard = {
  /** The agent's working directory. */
  workdir: string;
  /** The commands' own temp folder, also their HOME. */
  tmp: string;
};

type GuardedPaths = Guard & {
  /** The run's CODEX_HOME. */
  home: string;
  /** Codex's package folder: its binary and the `rg` it ships. */
  codexPackage: string;
  /** What Codex itself runs with; the commands' environment is made from it. */
  env: Readonly<Record<string, string | undefined>>;
};

const toml = (value: string) => JSON.stringify(value);

/** The path as given and, when it goes through a link, where it leads. */
function spellings(target: string): string[] {
  const absolute = path.resolve(target);
  try {
    return [...new Set([absolute, realpathSync(absolute)])];
  } catch {
    return [absolute];
  }
}

const contains = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return relative === "" || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
};

/**
 * What a command may touch, as the entries of the profile's `filesystem`
 * table. A more specific path wins over a broader one.
 */
export function filesystemRules(
  paths: Pick<GuardedPaths, "workdir" | "tmp" | "home" | "codexPackage">,
  platform: NodeJS.Platform = process.platform
): Map<string, "read" | "write" | "deny"> {
  const denied = [...new Set([...deniedReadPaths(), paths.home].flatMap(spellings))];
  const rules = new Map<string, "read" | "write" | "deny">();
  if (platform === "linux") {
    // Codex can't reopen a read-only folder inside a denied one here, and its
    // own binary may be in the home directory. So nothing is denied: only what
    // is listed exists for a command, and a top-level folder that holds
    // something private isn't listed.
    rules.set(":minimal", "read");
    for (const name of readdirSync("/").sort()) {
      const dir = `/${name}`;
      if (name === "proc" || name === "dev") continue; // the sandbox makes its own
      if (!denied.some((entry) => contains(dir, entry))) rules.set(dir, "read");
    }
  } else {
    rules.set(":root", "read");
  }
  rules.set(paths.codexPackage, "read");
  rules.set(paths.workdir, "write");
  rules.set(paths.tmp, "write");
  // Last, so that a denied path is never one of the paths above: a working
  // directory that is the home directory makes the run fail, not the home readable.
  for (const entry of denied) {
    if (platform !== "linux" || rules.has(entry)) rules.set(entry, "deny");
  }
  for (const entry of rules.keys()) {
    // Codex would read these as a pattern.
    if (/[*?[\]{}]/.test(entry)) throw new Error(`Codex can't protect a path with special characters: ${entry}`);
  }
  return rules;
}

/** The guarded run's settings, as top-level keys and tables of config.toml. */
export function guardedConfig(paths: GuardedPaths): { settings: string[]; tables: string[] } {
  // `CODEX_API_KEY` is added by the SDK, so it isn't in the environment yet.
  const hidden = new Set([...credentialEnvNames({ ...paths.env, CODEX_API_KEY: "" }), "CODEX_HOME"]);
  return {
    settings: [
      // Not `sandbox_mode`: Codex ignores the profile when that is set.
      `default_permissions = ${toml(PROFILE)}`,
      // A login shell would look for its profile in the home directory.
      `allow_login_shell = false`,
      // Kept in CODEX_HOME, which commands can't read.
      `features.shell_snapshot = false`,
      // Enforces the profile's domains.
      `features.network_proxy = true`,
      // What reaches the machine without going through the sandbox.
      `features.browser_use = false`,
      `features.browser_use_external = false`,
      `features.in_app_browser = false`,
      `features.computer_use = false`,
      `features.plugins = false`,
      `features.tool_suggest = false`,
      `features.skill_mcp_dependency_install = false`,
    ],
    tables: [
      "",
      // Whatever `.codex` settings the working directory has are not ours.
      `[projects.${toml(paths.workdir)}]`,
      `trust_level = "untrusted"`,
      "",
      `[permissions.${PROFILE}.filesystem]`,
      ...[...filesystemRules(paths)].map(([entry, access]) => `${toml(entry)} = ${toml(access)}`),
      "",
      `[permissions.${PROFILE}.network]`,
      `enabled = true`,
      `allow_local_binding = false`,
      "",
      `[permissions.${PROFILE}.network.domains]`,
      ...[...new Set(shellAllowedDomains())].map((domain) => `${toml(domain)} = "allow"`),
      "",
      "[shell_environment_policy]",
      `inherit = "all"`,
      "",
      "[shell_environment_policy.filters]",
      // Codex matches names without regard to case and refuses one listed twice.
      ...[...new Map([...hidden].map((name) => [name.toLowerCase(), name])).values()].map(
        (name) => `${toml(name)} = "exclude"`
      ),
      "",
      "[shell_environment_policy.set]",
      ...["HOME", "TMPDIR", "TMP", "TEMP"].map((name) => `${name} = ${toml(paths.tmp)}`),
    ],
  };
}

/**
 * What the sandbox has to prove before the model gets a shell: it starts, the
 * run's CODEX_HOME can't be read or written, and `/proc` shows the sandbox's own
 * processes. Where a container forbids mounting `/proc`, Codex carries on
 * without one. Nothing leaks then, but `ps`, `/dev/stdin` and whatever else
 * needs it fail in ways the model can't explain.
 */
const PROBE = `
cat "$1/config.toml" >/dev/null 2>&1 && { echo "it doesn't hide Codex's own files" >&2; exit 1; }
( : > "$1/probe" ) 2>/dev/null && { echo "it doesn't stop writes" >&2; exit 1; }
if [ "$(uname)" = Linux ]; then
  read -r pid rest < /proc/self/stat
  [ "$pid" = "$$" ] || { echo "the container doesn't let it mount /proc" >&2; exit 1; }
fi
echo apex-sandbox-ok
`;

/** Why Codex can't be confined on this machine, for the user; undefined when it can. */
export async function sandboxProblem(
  codex: string,
  guard: Guard,
  env: Record<string, string>,
  signal?: AbortSignal
): Promise<string | undefined> {
  const args = ["sandbox", "--permission-profile", PROFILE, "--cd", guard.workdir];
  args.push("--", "/bin/sh", "-c", PROBE, "sh", env.CODEX_HOME);
  return new Promise((resolve) => {
    execFile(codex, args, { env, signal, timeout: PROBE_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (!error && stdout.includes("apex-sandbox-ok")) return resolve(undefined);
      const lines = stderr.split("\n").map((line) => line.trim());
      const reason = lines.filter((line) => line && !line.startsWith("WARNING:")).at(-1);
      resolve(unavailable(reason ?? error?.message ?? "it gave no answer"));
    });
  });
}

/** Platforms where Codex can't give guarded mode's guarantees at all. */
export function unsupportedPlatform(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "darwin" || platform === "linux") return undefined;
  return (
    "Codex can't run directly on Windows here: its sandbox can't keep commands away from your files " +
    "and local network without administrator setup. Choose Claude or Pi for this agent, " +
    "or connect to an ApexBuild server that runs on Linux."
  );
}

function unavailable(reason: string): string {
  const advice =
    process.platform === "linux"
      ? " Install bubblewrap and allow it to create user namespaces (on Ubuntu 24.04 and later," +
        " that takes its AppArmor profile; in a container, extra security options)," +
        " or choose another runtime for this agent."
      : " Choose another runtime for this agent.";
  return `Codex can't run on this machine because its sandbox doesn't work here: ${reason.replace(/\.$/, "")}.${advice}`;
}
