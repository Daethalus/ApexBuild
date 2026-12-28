// What a run's environment takes over from the worker's: model credentials,
// proxy settings and a few of the runner's own switches. It goes to the
// container on stdin, so `docker inspect` and the process list show no secret.
import { readFileSync } from "node:fs";

import { MODEL_CREDENTIAL_ENV } from "@apex/protocol/model-secrets";
import { allowlistedEnv } from "@apex/provider-local";

/**
 * Of provider-local's allowlist, what means the same in a container. Not PATH,
 * HOME, SHELL and the like: those are the machine's.
 */
const PASSED: ReadonlySet<string> = new Set([
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "APEX_SHELL_ALLOWED_DOMAINS",
  "APEX_GIT_ALLOWED_PROTOCOLS",
  "APEX_ENABLE_SCRIPTED_RUNTIME",
  ...MODEL_CREDENTIAL_ENV,
]);

type Env = Readonly<Record<string, string | undefined>>;

export function containerEnvironment(env: Env): Record<string, string> {
  return Object.fromEntries(Object.entries(allowlistedEnv(env)).filter(([name]) => PASSED.has(name)));
}

const MAX_CA_BYTES = 1024 * 1024;

/**
 * The contents of `NODE_EXTRA_CA_CERTS`, for a company's own certificate
 * authority: the path means nothing in a container, so the launcher writes the
 * file there.
 */
export function extraCertificates(env: Env, log: (...args: unknown[]) => void): string | undefined {
  const file = env.NODE_EXTRA_CA_CERTS;
  if (!file) return undefined;
  try {
    const text = readFileSync(file, "utf8");
    if (text.length > MAX_CA_BYTES) throw new Error("it is larger than 1 MB");
    return text;
  } catch (error) {
    log(`NODE_EXTRA_CA_CERTS isn't passed on to runs: ${error instanceof Error ? error.message : error}`);
    return undefined;
  }
}
