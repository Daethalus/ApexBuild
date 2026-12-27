// Puts the workspace's model secrets (`RunAssignment.modelSecrets`) in the
// runner's environment, where the runtimes' SDKs read their credentials. It
// runs before model discovery and before any runtime runs. The runtimes' code
// is already loaded by then (`preloadRuntimes`); their SDKs read credentials
// per request, not at import.
import {
  isModelSecretName,
  MODEL_PROVIDERS,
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
