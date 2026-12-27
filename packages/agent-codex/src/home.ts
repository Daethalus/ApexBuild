// A private CODEX_HOME for one run: config.toml (the provider, sandbox, the
// MCP bridge to the platform tools), the agent's instructions, and the
// ChatGPT sign-in when the workspace configured one. Codex reads its provider
// and credential settings only from `$CODEX_HOME/config.toml` and
// `$CODEX_HOME/auth.json`, so the runner never touches a host's `~/.codex`.
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { AgentTool } from "@apex/agent";
import { modelCredentialNames, withoutModelCredentials } from "@apex/agent/credentials";
import { nodeEnv } from "@apex/agent/node";

import { codexBinary, codexPath, goBaseUrl } from "./catalog.ts";
import { guardedConfig, type Guard } from "./guarded.ts";
import { platformBridge, type PlatformBridge } from "./mcp.ts";

/** The temp folder of a guarded run's commands. */
const GUARD_TMP_PREFIX = "apex-codex-tmp-";

/** A TOML basic string. */
const toml = (value: string) => JSON.stringify(value);

export type CodexHomeOptions = {
  /** The provider that serves the run's model. */
  provider: "openai" | "opencode-go";
  model: string;
  /** The agent's instructions plus the environment text. */
  instructions: string;
  /** Whether Codex's own subagents stay available. */
  builtinSubagents: boolean;
  /** The context window of a model outside Codex's catalog, when known. */
  contextWindow?: number;
  /** The platform tools to offer over MCP. */
  tools?: AgentTool[];
  /** Aborts a tool call with the run. */
  signal?: AbortSignal;
  /** Confine the run to this working directory (guarded mode). Present without a value is an error. */
  guardedWorkdir?: string;
  /** A one-shot answer (a session title): no tools, no web search, read-only. */
  once?: boolean;
};

export type CodexHome = {
  dir: string;
  configFile: string;
  instructionsFile: string;
  authFile: string;
  /** What a guarded run is confined to. */
  guard?: Guard;
  /** The platform tools' MCP listener and server, when the run has tools. */
  bridge?: PlatformBridge;
};

/** Create the run's CODEX_HOME and fill it in. */
export async function createCodexHome(options: CodexHomeOptions): Promise<CodexHome> {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-codex-"));
  const configFile = path.join(dir, "config.toml");
  const instructionsFile = path.join(dir, "instructions.md");
  const authFile = path.join(dir, "auth.json");
  let bridge: PlatformBridge | undefined;
  let guard: Guard | undefined;
  try {
    await writeFile(instructionsFile, `${options.instructions.trim()}\n`, "utf8");
    // The workspace's sign-in, or the worker's own local login (a developer's
    // ~/.codex/auth.json, the way the Claude and Pi runtimes fall back to a
    // local login). The run's home is private, so Codex never reads that file
    // itself.
    // Only when it is what this run signs in with: not for OpenCode Go, nor
    // next to an API key, which Codex prefers.
    const auth =
      options.provider === "openai" && !process.env.OPENAI_API_KEY?.trim() && !process.env.CODEX_API_KEY?.trim()
        ? process.env.CODEX_AUTH_JSON?.trim() || (await localAuthJson())
        : undefined;
    if (auth) {
      // Codex refreshes the tokens in place; a malformed file fails every
      // request, so refuse it up front with something a person can act on.
      try {
        JSON.parse(auth);
      } catch {
        throw new Error(
          "CODEX_AUTH_JSON isn't valid JSON. Run `codex login` on your computer and paste the whole ~/.codex/auth.json."
        );
      }
      await writeFile(authFile, auth, { encoding: "utf8", mode: 0o600 });
      await chmod(authFile, 0o600).catch(() => {});
    }
    // The bridge needs the home's directory and the config needs the bridge.
    bridge = await platformBridge(
      options.tools ?? [],
      options.signal ?? new AbortController().signal,
      dir
    );
    const home = { dir, configFile, instructionsFile, authFile, ...(bridge && { bridge }) };
    if ("guardedWorkdir" in options) {
      // The sandbox compares real paths (macOS's temp folder is behind a link).
      guard = {
        workdir: await realpath(path.resolve(options.guardedWorkdir as string)),
        tmp: await realpath(await mkdtemp(path.join(tmpdir(), GUARD_TMP_PREFIX))),
      };
    }
    const guarded =
      guard &&
      guardedConfig({
        ...guard,
        home: dir,
        codexPackage: await realpath(path.join(path.dirname(codexBinary()), "..")),
        env: codexEnv(home, options.provider),
      });
    await writeFile(configFile, configToml(options, instructionsFile, bridge, guarded), "utf8");
    return { ...home, ...(guard && { guard }) };
  } catch (err) {
    await bridge?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (guard) await rm(guard.tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function configToml(
  options: CodexHomeOptions,
  instructionsFile: string,
  bridge: PlatformBridge | undefined,
  guarded: ReturnType<typeof guardedConfig> | undefined
): string {
  const once = options.once === true;
  const sandbox = once ? "read-only" : "danger-full-access";
  const webSearch = once || options.provider !== "openai" ? "disabled" : "live";
  const lines = [
    "# Written by ApexBuild for one run; nothing here is read from a host's ~/.codex.",
    `model = ${toml(options.model)}`,
    `model_provider = ${toml(options.provider)}`,
    // Effort controls computation; request a displayable summary for chat separately.
    ...(!once && options.provider === "openai" ? [`model_reasoning_summary = "auto"`] : []),
    `model_instructions_file = ${toml(instructionsFile)}`,
    `approval_policy = "never"`,
    ...(guarded ? guarded.settings : [`sandbox_mode = ${toml(sandbox)}`]),
    `web_search = ${toml(webSearch)}`,
    // The ChatGPT login refreshes auth.json; a file store is what the runner
    // can seed and read back, and the keyring doesn't exist in a sandbox.
    `cli_auth_credentials_store = "file"`,
    // No update checks, telemetry, history or bundled skills: a run only
    // needs the model and its tools.
    `check_for_update_on_startup = false`,
    `analytics.enabled = false`,
    `history.persistence = "none"`,
    `project_doc_max_bytes = 0`,
    `skills.bundled.enabled = false`,
    `skills.include_instructions = false`,
    `features.apps = false`,
    `features.hooks = false`,
    // Codex would clone its plugin catalogue from GitHub, and that git process
    // stays after the run where the network is slow, with the model key in its environment.
    `features.plugins = false`,
    // A one-shot answer needs no look at the machine it runs on.
    ...(once ? [`features.shell_tool = false`, `features.view_image = false`] : []),
    `agents.enabled = ${once ? "false" : options.builtinSubagents ? "true" : "false"}`,
    ...(options.contextWindow !== undefined
      ? [
          `model_context_window = ${options.contextWindow}`,
          `model_auto_compact_token_limit = ${Math.floor(options.contextWindow * 0.8)}`,
        ]
      : []),
    ...(options.provider === "opencode-go"
      ? [
          "",
          "[model_providers.opencode-go]",
          `name = "OpenCode Go"`,
          `base_url = ${toml(goBaseUrl())}`,
          `env_key = "OPENCODE_API_KEY"`,
          `wire_api = "responses"`,
        ]
      : []),
    ...(bridge
      ? [
          "",
          "[mcp_servers.apex]",
          `command = ${toml(process.execPath)}`,
          `args = [${toml(bridge.bridgeFile)}]`,
          `startup_timeout_sec = 60`,
          `tool_timeout_sec = 900`,
          `required = true`,
          // The backend checks every call. Next to a sandbox, "auto" would ask
          // somebody first, and nobody is there.
          `default_tools_approval_mode = ${toml(guarded ? "approve" : "auto")}`,
          "",
          "[mcp_servers.apex.env]",
          `APEX_MCP_TOOLS = ${toml(bridge.toolsFile)}`,
          `APEX_MCP_URL = ${toml(bridge.url)}`,
          // Codex starts the bridge with the runner's own binary, which may be Electron's.
          ...Object.entries(nodeEnv()).map(([name, value]) => `${name} = ${toml(value)}`),
        ]
      : []),
    ...(guarded?.tables ?? commandEnvironment()),
    "",
  ];
  return lines.join("\n");
}

/**
 * What commands inherit without guarded mode: everything but the model
 * credentials. Guarded mode has a stricter table of its own.
 */
function commandEnvironment(): string[] {
  return [
    "",
    "[shell_environment_policy]",
    `inherit = "all"`,
    "",
    "[shell_environment_policy.filters]",
    // Codex matches names without regard to case and refuses one listed twice.
    // CODEX_HOME holds the sign-in, so they aren't told where it is.
    ...[...new Set([...modelCredentialNames(), "CODEX_HOME"].map((name) => name.toUpperCase()))].map(
      (name) => `${toml(name)} = "exclude"`
    ),
  ];
}

/** The worker's own Codex sign-in, when it has one. */
async function localAuthJson(): Promise<string | undefined> {
  const home = process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
  try {
    const value = (await readFile(path.join(home, "auth.json"), "utf8")).trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

/** The credentials Codex reads from its environment, by the provider that serves the run. */
const CODEX_CREDENTIALS: Record<CodexHomeOptions["provider"], readonly string[]> = {
  // `OPENAI_API_KEY` reaches it as `CODEX_API_KEY`, from the SDK, and a
  // ChatGPT sign-in as auth.json.
  openai: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
  "opencode-go": ["OPENCODE_API_KEY"],
};

/**
 * The environment Codex runs in: the runner's, with this run's home and no
 * model credentials but the provider's. Its commands don't get those either
 * (`shell_environment_policy` in config.toml).
 */
export function codexEnv(
  home: Pick<CodexHome, "dir">,
  provider: CodexHomeOptions["provider"]
): Record<string, string> {
  const env = withoutModelCredentials(process.env, CODEX_CREDENTIALS[provider]);
  env.CODEX_HOME = home.dir;
  // Codex's package keeps the `rg` it searches with beside its binary. The
  // SDK puts it on the PATH only for a binary it found itself.
  const file = codexPath();
  const tools = file && path.join(path.dirname(file), "..", "codex-path");
  if (tools && existsSync(tools)) {
    const name = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[name] = [tools, env[name]].filter(Boolean).join(path.delimiter);
  }
  return env;
}

/**
 * The ChatGPT sign-in Codex wrote during the run, when it changed: fresh
 * access tokens and a rotated refresh token. Null when there was no
 * sign-in, or it wasn't refreshed.
 */
export async function refreshedAuthJson(home: CodexHome, seeded: string | undefined): Promise<string | null> {
  if (!seeded) return null;
  try {
    const current = (await readFile(home.authFile, "utf8")).trim();
    return current && current !== seeded ? current : null;
  } catch {
    return null;
  }
}

/**
 * Tells `mask` the sign-in in the run's auth.json, now and whenever the
 * returned function finds that Codex wrote a new one: an agent without a
 * sandbox can read that file.
 */
export function watchAuth(home: CodexHome, mask: ((value: string) => void) | undefined): () => void {
  let seen = "";
  const check = () => {
    if (!mask) return;
    try {
      const { mtimeMs, size, ino } = statSync(home.authFile);
      const version = `${mtimeMs}:${size}:${ino}`;
      if (version === seen) return;
      mask(readFileSync(home.authFile, "utf8"));
      seen = version;
    } catch {
      // No sign-in: the run uses a key.
    }
  };
  check();
  return check;
}

/** Stop the platform tools' listener and remove the run's home. */
export async function removeCodexHome(home: CodexHome): Promise<void> {
  await home.bridge?.close().catch(() => {});
  for (const dir of [home.dir, home.guard?.tmp]) {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
