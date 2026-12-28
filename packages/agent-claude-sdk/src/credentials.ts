// Keeps Claude Code's own credential out of the commands it runs. Commands
// inherit Claude Code's environment, `ANTHROPIC_API_KEY` included, and can
// read the environment it was started with in `/proc`. So the credential isn't
// in there: Claude Code reads it once from a pipe it is started with, which
// its commands don't inherit.
//
// Its own `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` isn't used: on Linux it needs
// bubblewrap, it turns `bypassPermissions` off, and it also removes the
// workspace's variables that look like credentials.
//
// Two cases keep the variable, and a hook unsets it at the start of each
// command instead: `ANTHROPIC_AUTH_TOKEN`, which can't be piped, and Windows,
// where the pipe is untried. (`CLAUDE_CODE_OAUTH_TOKEN` is never passed on to
// commands by Claude Code itself.)
import { spawn } from "node:child_process";
import type { Writable } from "node:stream";

import type { HookInput, HookJSONOutput, SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

import { withoutModelCredentials } from "@apex/agent/credentials";

/** The credentials Claude Code can use. */
const CLAUDE_CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/**
 * The runner's environment with no model credentials but Claude Code's: only
 * `credential` when the run was told which to use (`AgentRequest.credential`).
 */
export const claudeEnv = (credential?: string): Record<string, string> =>
  withoutModelCredentials(process.env, credential ? [credential] : CLAUDE_CREDENTIALS);

/** The variable that names the descriptor to read a credential from. */
const PIPED = {
  ANTHROPIC_API_KEY: "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
} as const;

/** The first descriptor after stdin, stdout and stderr. */
const CREDENTIAL_FD = 3;

/**
 * `env` with the credential taken out and the variable that says where it is
 * instead. Claude Code uses the API key when it has both.
 */
export function pipedCredential(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform
): { env: Record<string, string | undefined>; credential?: string } {
  if (platform === "win32") return { env };
  const name = env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN";
  const { ANTHROPIC_API_KEY: _key, CLAUDE_CODE_OAUTH_TOKEN: _token, ...rest } = env;
  const credential = env[name];
  return credential ? { env: { ...rest, [PIPED[name]]: String(CREDENTIAL_FD) }, credential } : { env: rest };
}

/** Starts Claude Code as the SDK does, with the credential in a pipe. */
export function spawnClaude(stderr?: (data: string) => void) {
  return (options: SpawnOptions): SpawnedProcess => {
    const { env, credential } = pipedCredential(options.env);
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: env as NodeJS.ProcessEnv,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe", ...(credential ? (["pipe"] as const) : [])],
      windowsHide: true,
    });
    child.stderr?.setEncoding("utf8");
    // Read even when nobody listens: a full pipe would stop Claude Code.
    child.stderr?.on("data", (data: string) => stderr?.(data));
    child.stderr?.on("error", () => {});
    if (credential) {
      const pipe = child.stdio[CREDENTIAL_FD] as Writable;
      // Claude Code may end before it reads the pipe; its exit says why.
      pipe.on("error", () => {});
      pipe.end(credential);
    }
    return child as unknown as SpawnedProcess;
  };
}

/** `command` with the credentials unset first, in the tool's own shell. */
export function withoutCredentials(tool: string, command: string): string {
  if (tool === "PowerShell") {
    const items = CLAUDE_CREDENTIALS.map((name) => `Env:${name}`).join(",");
    return `Remove-Item -Path ${items} -ErrorAction SilentlyContinue; ${command}`;
  }
  return `unset ${CLAUDE_CREDENTIALS.join(" ")}; ${command}`;
}

/** Whether Claude Code's environment still holds a credential that commands would inherit. */
export function credentialStaysInEnv(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform
): boolean {
  return Boolean(env.ANTHROPIC_AUTH_TOKEN || (platform === "win32" && env.ANTHROPIC_API_KEY));
}

/** The hook for that case, for runs without guarded mode (whose sandbox hides credentials itself). */
export const unsetCredentialsHooks = {
  PreToolUse: [
    {
      matcher: "Bash|PowerShell|Monitor",
      onFailure: "block" as const,
      hooks: [
        async (input: HookInput): Promise<HookJSONOutput> => {
          if (input.hook_event_name !== "PreToolUse") return { continue: true };
          const args = input.tool_input as Record<string, unknown> | null;
          if (typeof args?.command !== "string") return { continue: true };
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              updatedInput: { ...args, command: withoutCredentials(input.tool_name, args.command) },
            },
          };
        },
      ],
    },
  ],
};
