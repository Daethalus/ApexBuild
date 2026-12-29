// Puts the workspace's model secrets (`RunAssignment.modelSecrets`) in the
// runner's environment, where the runtimes' SDKs read their credentials. It
// runs before model discovery and before any runtime runs. The runtimes' code
// is already loaded by then (`preloadRuntimes`); their SDKs read credentials
// per request, not at import.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import {
  isModelSecretName,
  MODEL_CREDENTIAL_ENV,
  MODEL_PROVIDERS,
  type ModelSecretChoice,
  type ModelSecretValues,
} from "@apex/protocol/model-secrets";

/**
 * Set the secrets in `env`. For each provider the workspace configured, the
 * runner's own credentials for that provider are cleared first, so the
 * workspace's always win (Claude Code would prefer a runner's API key to the
 * workspace's OAuth token). Providers the workspace left empty keep the
 * runner's credentials. Returns the names set, for the log.
 */
export function applyModelSecrets(
  secrets: ModelSecretValues | undefined,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const given = Object.entries(secrets ?? {}).filter(
    (entry): entry is [keyof ModelSecretValues, string] =>
      isModelSecretName(entry[0]) && typeof entry[1] === "string" && entry[1].length > 0
  );
  if (!given.length) return [];
  const names = new Set<string>(given.map(([name]) => name));
  for (const provider of MODEL_PROVIDERS) {
    if (!provider.secrets.some((secret) => names.has(secret.name))) continue;
    for (const name of provider.replaces) delete env[name];
  }
  for (const [name, value] of given) env[name] = value;
  return [...names];
}

/**
 * Put a secret chosen for the next attempt where the runtimes read it. The
 * provider's other variables stay for the model report, so the runtime is also
 * told which one to use (`AgentRequest.credential`).
 */
export function useModelSecret({ name, value }: ModelSecretChoice, env: NodeJS.ProcessEnv = process.env): void {
  env[name] = value;
}

/**
 * Every model credential an agent could come across, to mask it: the ones the
 * run was given, those of the runner's own environment (call this before
 * `applyModelSecrets` replaces them), and the sign-ins the runtimes keep in
 * the home directory, which they fall back to.
 */
export async function knownCredentials(
  secrets: ModelSecretValues | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir()
): Promise<string[]> {
  const files = [
    path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), ".credentials.json"),
    path.join(env.CODEX_HOME || path.join(home, ".codex"), "auth.json"),
    path.join(env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"), "auth.json"),
  ];
  const values = [
    ...Object.values(secrets ?? {}),
    ...MODEL_CREDENTIAL_ENV.map((name) => env[name]),
    ...(await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => undefined)))),
  ];
  return values.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}
