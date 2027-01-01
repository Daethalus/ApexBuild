// A private CODEX_HOME for one run: config.toml (the provider, sandbox, the
// MCP bridge to the platform tools), the agent's instructions, and the
// ChatGPT sign-in: the workspace's, or a copy of this computer's own. Codex
// reads its provider and credential settings only from
// `$CODEX_HOME/config.toml` and `$CODEX_HOME/auth.json`, so a run doesn't use
// a host's `~/.codex` itself. Only a refreshed sign-in goes back there.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { AgentContext, AgentTool, RequestEndpoint } from "@apex/agent";
import { modelCredentialNames, withoutModelCredentials } from "@apex/agent/credentials";
import { nodeEnv } from "@apex/agent/node";

import { codexBinary, goBaseUrl, type ProviderChoice } from "./catalog.ts";
import { guardedConfig, type Guard } from "./guarded.ts";
import { platformBridge, type PlatformBridge } from "./mcp.ts";

/** The temp folder of a guarded run's commands. */
const GUARD_TMP_PREFIX = "apex-codex-tmp-";

/** A TOML basic string. */
const toml = (value: string) => JSON.stringify(value);

export type CodexHomeOptions = {
  /** The provider that serves the run's model. */
  provider: ProviderChoice["id"];
  /** Where the model is, for the provider "openai-compatible". */
  endpoint?: RequestEndpoint;
  /** By the provider's own id. */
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
  /** The working directory of the run's thread. */
  workdir?: string;
  /** Confine the run to this working directory (guarded mode). Present without a value is an error. */
  guardedWorkdir?: string;
  /** A one-shot answer (a session title): no tools, no web search, read-only. */
  once?: boolean;
  /** `AgentRequest.credential`. */
  credential?: string;
};

export type CodexHome = {
  dir: string;
  configFile: string;
  instructionsFile: string;
  authFile: string;
  /** The ChatGPT sign-in `authFile` started with, when the run has one. */
  signIn?: ChatGptSignIn;
  /** What a guarded run is confined to. */
  guard?: Guard;
  /** `CodexHomeOptions.endpoint`. */
  endpoint?: RequestEndpoint;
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
    // Only when it is what this run signs in with: not for OpenCode Go, nor
    // next to an API key, which Codex prefers unless the run was told otherwise.
    const wanted = options.credential === "CODEX_AUTH_JSON" || !openAiKey();
    const signIn = options.provider === "openai" && wanted ? await chatGptSignIn() : undefined;
    if (signIn) {
      // Codex refreshes the tokens in place; a malformed file fails every
      // request, so refuse it up front with something a person can act on.
      try {
        JSON.parse(signIn.json);
      } catch {
        if (signIn.file) throw new Error("This computer's Codex sign-in (auth.json) isn't valid JSON. Run `codex login` again.");
        throw new Error(
          "CODEX_AUTH_JSON isn't valid JSON. Run `codex login` on your computer and paste the whole ~/.codex/auth.json."
        );
      }
      await writeFile(authFile, signIn.json, { encoding: "utf8", mode: 0o600 });
      await chmod(authFile, 0o600).catch(() => {});
    }
    // The bridge needs the home's directory and the config needs the bridge.
    bridge = await platformBridge(
      options.tools ?? [],
      options.signal ?? new AbortController().signal,
      dir
    );
    const home = {
      dir,
      configFile,
      instructionsFile,
      authFile,
      ...(signIn && { signIn }),
      ...(options.endpoint && { endpoint: options.endpoint }),
      ...(bridge && { bridge }),
    };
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
    // `guardedConfig` has its own.
    const { workdir } = options;
    const projects = workdir && !guard ? [...new Set([path.resolve(workdir), await realpath(workdir)])] : [];
    await writeFile(configFile, configToml(options, instructionsFile, bridge, guarded, projects), "utf8");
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
  guarded: ReturnType<typeof guardedConfig> | undefined,
  /** The working directory of a run that isn't guarded, by each of its names. */
  projects: string[]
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
    ...(options.endpoint
      ? [
          "",
          "[model_providers.openai-compatible]",
          `name = ${toml(options.endpoint.service ?? "OpenAI-compatible API")}`,
          `base_url = ${toml(options.endpoint.baseUrl)}`,
          // Codex refuses to start when the variable is named but not set.
          ...(options.endpoint.apiKey ? [`env_key = ${toml(ENDPOINT_KEY)}`] : []),
          `wire_api = "responses"`,
          ...(options.endpoint.headers
            ? [`http_headers = { ${Object.entries(options.endpoint.headers).map((header) => header.map(toml).join(" = ")).join(", ")} }`]
            : []),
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
    // Codex's app-server trusts the folder of a thread with full access unless
    // it is told otherwise, and then takes settings and MCP servers from a
    // `.codex/config.toml` in it: a repository's, or one the agent wrote.
    ...projects.flatMap((project) => ["", `[projects.${toml(project)}]`, `trust_level = "untrusted"`]),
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

/** The OpenAI API key a run would use. Codex prefers it to a ChatGPT sign-in. */
export const openAiKey = (): string | undefined =>
  process.env.OPENAI_API_KEY?.trim() || process.env.CODEX_API_KEY?.trim() || undefined;

export type ChatGptSignIn = {
  /** An auth.json's content. */
  json: string;
  /** The computer's own auth.json, when it came from there and not from `CODEX_AUTH_JSON`. */
  file?: string;
};

/**
 * The ChatGPT sign-in of a run without an API key: the workspace's, or the
 * computer's own (`~/.codex/auth.json`), the way the Claude and Pi runtimes
 * fall back to a local login.
 */
export async function chatGptSignIn(): Promise<ChatGptSignIn | undefined> {
  const given = process.env.CODEX_AUTH_JSON?.trim();
  if (given) return { json: given };
  const file = path.join(process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex"), "auth.json");
  const json = await readFile(file, "utf8").then((text) => text.trim(), () => "");
  return json ? { json, file } : undefined;
}

/** The variable Codex reads an endpoint's key from. It is only in Codex's own environment. */
const ENDPOINT_KEY = "OPENAI_COMPATIBLE_API_KEY";

/** The credentials Codex reads from its environment, by the provider that serves the run. */
const CODEX_CREDENTIALS: Record<CodexHomeOptions["provider"], readonly string[]> = {
  // `OPENAI_API_KEY` reaches it over the app-server's protocol, or as
  // `CODEX_API_KEY` from the SDK, and a ChatGPT sign-in as auth.json.
  openai: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
  "opencode-go": ["OPENCODE_API_KEY"],
  // From the run's endpoint, below.
  "openai-compatible": [],
};

/**
 * The environment Codex runs in: the runner's, with this run's home and no
 * model credentials but the provider's. Its commands don't get those either
 * (`shell_environment_policy` in config.toml).
 */
export function codexEnv(
  home: Pick<CodexHome, "dir" | "endpoint">,
  provider: CodexHomeOptions["provider"]
): Record<string, string> {
  const env = withoutModelCredentials(process.env, CODEX_CREDENTIALS[provider]);
  env.CODEX_HOME = home.dir;
  if (home.endpoint?.apiKey) env[ENDPOINT_KEY] = home.endpoint.apiKey;
  // Codex's package keeps the `rg` it searches with beside its binary.
  const tools = path.join(path.dirname(codexBinary()), "..", "codex-path");
  if (existsSync(tools)) {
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
 * Keep the ChatGPT sign-in Codex refreshed during the run. A refresh replaces
 * the refresh token, so whoever still has the old one ends up signed out: the
 * new one goes back where the run's came from, the workspace's secret or the
 * computer's own auth.json. Best effort, never throws. Call it when Codex has
 * ended, before `removeCodexHome`.
 */
export async function keepRefreshedSignIn(
  home: CodexHome,
  { saveSecret, log }: Pick<AgentContext, "saveSecret" | "log">
): Promise<void> {
  const { signIn } = home;
  const refreshed = await refreshedAuthJson(home, signIn?.json);
  if (!signIn || !refreshed) return;
  try {
    if (!signIn.file) await saveSecret?.("CODEX_AUTH_JSON", refreshed, signIn.json);
    else if (await replaceSignIn(signIn.file, signIn.json, refreshed)) {
      log("[codex]", "Kept the refreshed ChatGPT sign-in in this computer's auth.json.");
    } else {
      log("[codex]", "This computer's auth.json changed during the run, so the refreshed ChatGPT sign-in wasn't written to it.");
    }
  } catch (err) {
    log("[codex]", `Couldn't keep the refreshed ChatGPT sign-in: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The tokens in an auth.json; none when it isn't a whole one. */
function tokensOf(json: string): Record<string, unknown> {
  try {
    return (JSON.parse(json) as { tokens?: Record<string, unknown> } | null)?.tokens ?? {};
  } catch {
    return {}; // without the parser's message, which quotes the text
  }
}

/**
 * Put `next` in the computer's auth.json, in one step, if it still holds
 * `previous`. False when it doesn't: whoever changed it (`codex login`,
 * another run) has the newer sign-in.
 */
async function replaceSignIn(file: string, previous: string, next: string): Promise<boolean> {
  // Codex may have been killed while it wrote, and an agent without a sandbox
  // can write to its copy: only a whole sign-in to the same account goes back.
  const tokens = tokensOf(next);
  if (typeof tokens.refresh_token !== "string" || !tokens.refresh_token || typeof tokens.access_token !== "string") {
    throw new Error("Codex left no whole sign-in.");
  }
  if (tokens.account_id !== tokensOf(previous).account_id) throw new Error("It is for another account.");
  // Beside the file itself, which a link may lead to.
  const target = await realpath(file);
  const temp = `${target}.apex-${randomUUID()}`;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(`${next}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if ((await readFile(target, "utf8")).trim() !== previous) return false;
    await rename(temp, target);
    return true;
  } finally {
    await rm(temp, { force: true }).catch(() => {});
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
