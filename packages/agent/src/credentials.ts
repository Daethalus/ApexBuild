// Which model credentials a process may see. The runner's environment holds
// those of every provider, because the runtimes read them there. A runtime's
// own process gets only the ones it can use, and the commands an agent runs
// get none, with or without a sandbox: one `env` would put them in the
// transcript. The workspace's own environment variables stay: they are meant
// for commands, and none can have the name of a model credential
// (`envVarNameProblem`).
import { MODEL_CREDENTIAL_ENV } from "@apex/protocol/model-secrets";

type Env = Readonly<Record<string, string | undefined>>;

/** Every name a model credential has: the providers', and those `APEX_CREDENTIAL_ENV` lists. */
export function modelCredentialNames(env: Env = process.env): string[] {
  const listed = (env.APEX_CREDENTIAL_ENV ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return [...new Set([...MODEL_CREDENTIAL_ENV, ...listed])];
}

/**
 * `env` without the model credentials, except those named in `keep` (what a
 * runtime's own process needs). Names are compared without regard to case, as
 * Windows does.
 */
export function withoutModelCredentials(
  env: Env = process.env,
  keep: readonly string[] = []
): Record<string, string> {
  const kept = new Set(keep.map((name) => name.toUpperCase()));
  const hidden = new Set(
    modelCredentialNames(env)
      .map((name) => name.toUpperCase())
      .filter((name) => !kept.has(name))
  );
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !hidden.has(name.toUpperCase())) out[name] = value;
  }
  return out;
}
