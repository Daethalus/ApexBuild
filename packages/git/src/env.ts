// The environment of every git command the backend and the runner run.
// Written once, because it is what keeps inherited git state, credential
// helpers, fsmonitors and hooks from interfering with a clone.
import { basicAuth } from "./url.ts";

export type GitAuth = { username: string; token: string };

export type GitEnvOptions = {
  auth?: { origin: string } & GitAuth;
  author?: { name: string; email: string };
  /** An empty directory used as core.hooksPath. */
  hooksDir: string;
};

/** Config entries, in the order they are passed to git. */
type Config = [key: string, value: string];

/**
 * Build git's environment from `base` (the caller's environment by default):
 * inherited `GIT_*` and credential-helper state removed, prompts disabled,
 * and the safe configuration passed through `GIT_CONFIG_*`, which acts like
 * `-c` and keeps tokens off the command line.
 */
export function gitEnv(
  options: GitEnvOptions,
  base: Record<string, string | undefined> = process.env
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (key.startsWith("GIT_")) continue;
    if (key === "SSH_ASKPASS" || key.startsWith("GCM_")) continue;
    env[key] = value;
  }

  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";

  const config: Config[] = [
    // Reset the helper list: never ask Git Credential Manager or a keychain.
    ["credential.helper", ""],
    ["protocol.allow", "never"],
    ["protocol.https.allow", "always"],
  ];
  for (const protocol of allowedProtocols(base)) {
    // `https` is always allowed above; adding it again would repeat the key.
    if (protocol !== "https") config.push([`protocol.${protocol}.allow`, "always"]);
  }
  config.push(["core.hooksPath", options.hooksDir], ["core.fsmonitor", "false"]);

  if (options.auth) {
    const origin = normalizeOrigin(options.auth.origin);
    config.push([
      `http.${origin}/.extraHeader`,
      `Authorization: Basic ${basicAuth(options.auth.username, options.auth.token)}`,
    ]);
  }

  env.GIT_CONFIG_COUNT = String(config.length);
  for (const [index, [key, value]] of config.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  }

  if (options.author) {
    env.GIT_AUTHOR_NAME = options.author.name;
    env.GIT_AUTHOR_EMAIL = options.author.email;
    env.GIT_COMMITTER_NAME = options.author.name;
    env.GIT_COMMITTER_EMAIL = options.author.email;
  }
  return env;
}

/** Additional protocols tests (and unusual self-hosted setups) allow. */
export function allowedProtocols(
  base: Record<string, string | undefined> = process.env
): string[] {
  return [
    ...new Set(
      (base.APEX_GIT_ALLOWED_PROTOCOLS ?? "")
        .split(",")
        .map((p) => p.trim().toLowerCase())
        .filter((p) => /^[a-z0-9+.-]+$/.test(p))
    ),
  ];
}

/** `scheme://host[:port]`, lowercased, without a path. */
function normalizeOrigin(origin: string): string {
  const parsed = new URL(origin);
  return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
}
