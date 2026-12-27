// The stdio command's configuration, from the environment. The API key is a
// personal key from Settings → API keys in Apex.
export type Config = {
  /** The Apex app's URL, without a trailing slash, e.g. http://localhost:3000. */
  baseUrl: string;
  apiKey: string;
  /** Default workspace for tool calls that don't name one. */
  workspace?: string;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function baseUrlOf(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw) {
    throw new ConfigError(
      "APEX_URL is required. Set it to your Apex app's URL, e.g. APEX_URL=https://apex.example.com."
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`APEX_URL must be an absolute http(s) URL, not "${raw}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`APEX_URL must start with http:// or https://, not "${raw}".`);
  }
  return url.toString().replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env.APEX_API_KEY?.trim();
  if (!apiKey) {
    throw new ConfigError(
      "APEX_API_KEY is required. Create a key under Settings → API keys in Apex and set APEX_API_KEY=apex_...."
    );
  }
  const workspace = env.APEX_WORKSPACE?.trim();
  return { baseUrl: baseUrlOf(env.APEX_URL), apiKey, ...(workspace && { workspace }) };
}
