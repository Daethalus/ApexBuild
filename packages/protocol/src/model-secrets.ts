// Credentials a user keeps for the model providers their agents' runtimes
// call (Settings → Model secrets), shared by the app's
// settings API and the runner. Each secret is an environment variable the
// runtime's SDK reads. The backend stores them encrypted and sends the
// secrets of the session's user with every run's assignment; the runner puts
// them in its environment before any runtime loads. Values are accepted but
// never returned to a browser: `ModelSecret` only carries the last four
// characters.

/** The runtimes model secrets serve, by `RuntimeInfo.id`, with the names settings use. */
export const MODEL_SECRET_RUNTIMES = {
  "claude-agent-sdk": "Claude Code",
  "codex-sdk": "Codex",
  "pi-coding-agent": "Pi",
} as const;

export type ModelSecretRuntime = keyof typeof MODEL_SECRET_RUNTIMES;

/** One field of a provider: an environment variable a runtime reads. */
export type ModelSecretDefinition = {
  /** The environment variable, e.g. "ANTHROPIC_API_KEY". */
  name: string;
  label: string;
  /** Where to get it and how the runtimes use it. */
  description: string;
  placeholder: string;
  /**
   * The value is a small file's contents (a JSON token bundle), not a key:
   * settings shows a text area and the value may span lines.
   */
  multiline?: boolean;
};

/**
 * A model provider and the secrets it takes. Settings list providers, not
 * runtimes: one provider's key can serve several runtimes (Claude Code and Pi
 * both use an Anthropic API key), and Pi alone knows dozens of providers.
 */
export type ModelProviderDefinition = {
  id: string;
  name: string;
  /** The runtimes that use any of its secrets. */
  runtimes: readonly ModelSecretRuntime[];
  description: string;
  secrets: readonly ModelSecretDefinition[];
  /**
   * The variables the runner clears before setting a user's secrets of this
   * provider, so a credential from the runner's own environment can't take
   * precedence over the user's (Claude Code prefers an API key to an OAuth
   * token, for one).
   */
  replaces: readonly string[];
};

/** Alphabetical by name; the settings picker lists them in this order. */
export const MODEL_PROVIDERS = [
  {
    id: "anthropic",
    name: "Anthropic",
    runtimes: ["claude-agent-sdk", "pi-coding-agent"],
    description:
      "Claude models. Claude Code takes either secret and uses the API key when both are set; Pi uses the API key.",
    secrets: [
      {
        name: "CLAUDE_CODE_OAUTH_TOKEN",
        label: "Claude Code OAuth token",
        description: "Bills your Claude subscription, for Claude Code only. Create one with `claude setup-token`.",
        placeholder: "sk-ant-oat01-…",
      },
      {
        name: "ANTHROPIC_API_KEY",
        label: "API key",
        description: "Bills your Anthropic API account. Create one in the Claude Console.",
        placeholder: "sk-ant-api03-…",
      },
    ],
    replaces: [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    runtimes: ["codex-sdk", "pi-coding-agent"],
    description:
      "GPT models. Codex accepts an API key or a ChatGPT sign-in; Pi uses the API key. Codex uses the API key when both are set.",
    secrets: [
      {
        name: "OPENAI_API_KEY",
        label: "API key",
        description: "Bills your OpenAI API account. Create one on the OpenAI platform.",
        placeholder: "sk-proj-…",
      },
      {
        name: "CODEX_AUTH_JSON",
        label: "ChatGPT sign-in",
        description:
          "Bills your ChatGPT plan, for Codex only. On your computer, set `cli_auth_credentials_store = \"file\"` in `~/.codex/config.toml`, run `codex login`, then paste the whole contents of `~/.codex/auth.json`.",
        placeholder: '{ "auth_mode": "chatgpt", "tokens": { … }, "last_refresh": "…" }',
        multiline: true,
      },
    ],
    replaces: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_AUTH_JSON", "CODEX_ACCESS_TOKEN"],
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    runtimes: ["codex-sdk", "pi-coding-agent"],
    description: "OpenCode's model subscription: GLM, Kimi, Qwen, DeepSeek and more.",
    secrets: [
      {
        name: "OPENCODE_API_KEY",
        label: "API key",
        description: "Create one in your OpenCode account settings.",
        placeholder: "sk-…",
      },
    ],
    replaces: ["OPENCODE_API_KEY"],
  },
] as const satisfies readonly ModelProviderDefinition[];

export type ModelSecretName = (typeof MODEL_PROVIDERS)[number]["secrets"][number]["name"];

export const MODEL_SECRET_NAMES: readonly ModelSecretName[] = MODEL_PROVIDERS.flatMap((provider) =>
  provider.secrets.map((secret) => secret.name)
);

export const isModelSecretName = (value: unknown): value is ModelSecretName =>
  typeof value === "string" && (MODEL_SECRET_NAMES as readonly string[]).includes(value);

/**
 * Every variable the runtimes read a model credential from: each provider's
 * secrets and the variables it `replaces`. The local provider passes these
 * from the server's environment to its runners, so a developer can keep
 * their own keys there.
 */
export const MODEL_CREDENTIAL_ENV: readonly string[] = [
  ...new Set(
    MODEL_PROVIDERS.flatMap((provider) => [
      ...provider.secrets.map((secret) => secret.name),
      ...provider.replaces,
    ])
  ),
];

/** Longest value accepted. */
export const MODEL_SECRET_VALUE_LIMIT = 10_000;

/**
 * The secrets a runtime may refresh during a run and write back, because the
 * provider rotates them (Codex rewrites auth.json's tokens). Everything else
 * is write-once from settings.
 */
export const ROTATABLE_MODEL_SECRETS = ["CODEX_AUTH_JSON"] as const;

export const isRotatableModelSecret = (value: unknown): value is ModelSecretName =>
  typeof value === "string" && (ROTATABLE_MODEL_SECRETS as readonly string[]).includes(value);

/** A stored secret as settings show it. */
export type ModelSecret = {
  name: ModelSecretName;
  /** The value's last 4 characters. */
  hint: string;
  /** False when the value can't be decrypted with the current key. */
  readable: boolean;
  updatedAt: string;
};

/** Response of `GET /api/account/model-secrets`: the signed-in user's secrets. */
export type ModelSecretList = {
  secrets: ModelSecret[];
  /** Secrets are encrypted with the built-in development key. */
  developmentKey: boolean;
};

/** Body of `PUT /api/account/model-secrets/:name`. */
export type SetModelSecretInput = { value: string };

/** The secrets a run gets, by variable name. */
export type ModelSecretValues = Partial<Record<ModelSecretName, string>>;
