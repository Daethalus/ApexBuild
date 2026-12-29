// Puts a workspace's environment variables (`RunAssignment.environmentVariables`,
// Workspace → Environment variables) in the runner's environment, where the
// agent's shell and scripts inherit them. Runs before any runtime starts and
// before model secrets, so a personal model credential still wins where both
// name a provider's variable (the backend refuses model credential names in
// workspace variables anyway).
import { envVarNameProblem } from "@apex/protocol/env-vars";

export type EnvironmentVariableValues = Record<string, string>;

/**
 * Set `variables` in `env`. Invalid or reserved names are skipped as a second
 * line of defence (the backend refuses them when saved). Returns the names
 * set, for the runner's log (never values). Also records the names in
 * `APEX_WORKSPACE_ENV_NAMES`, so the guarded-mode shell sandbox doesn't hide
 * the workspace's own variables from the scripts that are meant to use them.
 */
export function applyEnvironmentVariables(
  variables: EnvironmentVariableValues | undefined,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const applied: string[] = [];
  for (const [name, value] of Object.entries(variables ?? {})) {
    if (envVarNameProblem(name) !== null) continue;
    if (typeof value !== "string" || value.length === 0 || value.includes("\0")) continue;
    env[name] = value;
    applied.push(name);
  }
  if (applied.length) env.APEX_WORKSPACE_ENV_NAMES = applied.join(",");
  else delete env.APEX_WORKSPACE_ENV_NAMES;
  return applied;
}
