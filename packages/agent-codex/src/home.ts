// A private CODEX_HOME for one run: config.toml (the provider, sandbox, the
// MCP bridge to the platform tools), the agent's instructions, and the
// ChatGPT sign-in when the workspace configured one. Codex reads its provider
// and credential settings only from `$CODEX_HOME/config.toml` and
// `$CODEX_HOME/auth.json`, so the runner never touches a host's `~/.codex`.
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { AgentTool } from "@apex/agent";
import { nodeEnv } from "@apex/agent/node";

import { codexPath, goBaseUrl } from "./catalog.ts";
import { platformBridge, type PlatformBridge } from "./mcp.ts";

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
  /** A one-shot answer (a session title): no tools, no web search, read-only. */
  once?: boolean;
};

export type CodexHome = {
  dir: string;
  configFile: string;
  instructionsFile: string;
  authFile: string;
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
  try {
    await writeFile(instructionsFile, `${options.instructions.trim()}\n`, "utf8");
    // The workspace's sign-in, or the worker's own local login (a developer's
    // ~/.codex/auth.json, the way the Claude and Pi runtimes fall back to a
    // local login). The run's home is private, so Codex never reads that file
    // itself.
    const auth =
      process.env.CODEX_AUTH_JSON?.trim() ??
      (options.provider === "openai" && !process.env.OPENAI_API_KEY?.trim() && !process.env.CODEX_API_KEY?.trim()
        ? await localAuthJson()
        : undefined);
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
    await writeFile(
      configFile,
      configToml(options, instructionsFile, bridge),
      "utf8"
    );
    return { dir, configFile, instructionsFile, authFile, ...(bridge && { bridge }) };
  } catch (err) {
    await bridge?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function configToml(
  options: CodexHomeOptions,
  instructionsFile: string,
  bridge: PlatformBridge | undefined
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
    `sandbox_mode = ${toml(sandbox)}`,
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
          `default_tools_approval_mode = "auto"`,
          "",
          "[mcp_servers.apex.env]",
          `APEX_MCP_TOOLS = ${toml(bridge.toolsFile)}`,
          `APEX_MCP_URL = ${toml(bridge.url)}`,
          // Codex starts the bridge with the runner's own binary, which may be Electron's.
          ...Object.entries(nodeEnv()).map(([name, value]) => `${name} = ${toml(value)}`),
        ]
      : []),
    "",
  ];
  return lines.join("\n");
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

/** The environment Codex runs in: the runner's, with this run's home and without the seeded secret. */
export function codexEnv(home: CodexHome): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) env[name] = value;
  }
  env.CODEX_HOME = home.dir;
  // The sign-in is in auth.json now; the agent's shell has no business
  // reading the token bundle from its environment too. An access token stays:
  // Codex reads it from the environment itself.
  delete env.CODEX_AUTH_JSON;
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

/** Stop the platform tools' listener and remove the run's home. */
export async function removeCodexHome(home: CodexHome): Promise<void> {
  await home.bridge?.close().catch(() => {});
  await rm(home.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
