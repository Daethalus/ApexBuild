// Credentials a user keeps for the model providers their agents' runtimes
// call (Settings → Model secrets), shared by the app's
// settings API and the runner. Each secret is a value for an environment
// variable the runtime's SDK reads, and a user can have several for the same
// one: two Claude subscriptions, say. Agents only choose a provider's model;
// which secret pays for a run is decided when it starts
// (`ModelSecretStrategy`). The backend stores them encrypted and sends the
// chosen ones with the run's assignment; the runner puts
// them in its environment before any runtime loads. Values are accepted but
// never returned to a browser: `ModelSecret` only carries the last four
// characters.
//
// One provider is a kind of service rather than a service: an OpenAI-compatible
// API, which each of its secrets gives the address of (`model-endpoints.ts`).
// The providers in `MODEL_SERVICES` are such services too, at a known address.
import { type EndpointModelLimits, MODEL_SERVICES, type ModelEndpoint, modelService, type ModelService } from "./model-endpoints.ts";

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
  /** The runtimes that can sign in with it. */
  runtimes: readonly ModelSecretRuntime[];
  /** Where to get it and how the runtimes use it. */
  description: string;
  placeholder: string;
  /**
   * The value is a small file's contents (a JSON token bundle), not a key:
   * settings shows a text area and the value may span lines.
   */
  multiline?: boolean;
  /**
   * The secret is for a service of the user's choice: it comes with a base URL
   * and an API (`ModelEndpoint`), and the value may be empty, for a service
   * without keys. The runner hands it to the runtime with the request instead
   * of setting the variable.
   */
  endpoint?: boolean;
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
      "Claude models. Claude Code takes a subscription's token or an API key; Pi needs an API key.",
    secrets: [
      {
        name: "CLAUDE_CODE_OAUTH_TOKEN",
        label: "Claude Code OAuth token",
        runtimes: ["claude-agent-sdk"],
        description: "Bills your Claude subscription, for Claude Code only. Create one with `claude setup-token`.",
        placeholder: "sk-ant-oat01-…",
      },
      {
        name: "ANTHROPIC_API_KEY",
        label: "API key",
        runtimes: ["claude-agent-sdk", "pi-coding-agent"],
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
    id: "command-code",
    name: MODEL_SERVICES["command-code"].name,
    runtimes: ["codex-sdk", "pi-coding-agent"],
    description: "One key for GPT, Gemini, GLM, Kimi, DeepSeek, Qwen and more, on a Command Code plan or credits.",
    secrets: [
      {
        name: "COMMAND_CODE_API_KEY",
        label: "API key",
        runtimes: ["codex-sdk", "pi-coding-agent"],
        description: "Create one under API keys in Command Code Studio. The Go plan has no API access.",
        placeholder: "Your Command Code key",
      },
    ],
    replaces: ["COMMAND_CODE_API_KEY"],
  },
  {
    id: "openai",
    name: "OpenAI",
    runtimes: ["codex-sdk", "pi-coding-agent"],
    description:
      "GPT models. Codex takes a ChatGPT sign-in or an API key; Pi needs an API key.",
    secrets: [
      {
        name: "OPENAI_API_KEY",
        label: "API key",
        runtimes: ["codex-sdk", "pi-coding-agent"],
        description: "Bills your OpenAI API account. Create one on the OpenAI platform.",
        placeholder: "sk-proj-…",
      },
      {
        name: "CODEX_AUTH_JSON",
        label: "ChatGPT sign-in",
        runtimes: ["codex-sdk"],
        description:
          "Bills your ChatGPT plan, for Codex only. On your computer, set `cli_auth_credentials_store = \"file\"` in `~/.codex/config.toml`, run `codex login`, then paste the whole contents of `~/.codex/auth.json`.",
        placeholder: '{ "auth_mode": "chatgpt", "tokens": { … }, "last_refresh": "…" }',
        multiline: true,
      },
    ],
    replaces: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_AUTH_JSON", "CODEX_ACCESS_TOKEN"],
  },
  {
    id: "openai-compatible",
    name: "OpenAI-compatible API",
    runtimes: ["codex-sdk", "pi-coding-agent"],
    description:
      "Any service with OpenAI's API at its own URL: OpenRouter, Groq, vLLM, Ollama, a gateway and more.",
    secrets: [
      {
        name: "OPENAI_COMPATIBLE_API_KEY",
        label: "API key",
        runtimes: ["codex-sdk", "pi-coding-agent"],
        description: "The service's own key. Leave it blank if the service doesn't ask for one.",
        placeholder: "sk-…",
        endpoint: true,
      },
    ],
    replaces: ["OPENAI_COMPATIBLE_API_KEY"],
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
        runtimes: ["codex-sdk", "pi-coding-agent"],
        description: "Create one in your OpenCode account settings.",
        placeholder: "sk-…",
      },
    ],
    replaces: ["OPENCODE_API_KEY"],
  },
  {
    id: "vercel-token-pass",
    name: MODEL_SERVICES["vercel-token-pass"].name,
    runtimes: ["codex-sdk", "pi-coding-agent"],
    description: "Vercel's subscription for open models through its AI Gateway: GLM, Kimi, DeepSeek and more.",
    secrets: [
      {
        // Not `AI_GATEWAY_API_KEY`: apps the agents work on read that one, so
        // it has to stay free for a workspace's environment variables.
        name: "VERCEL_TOKEN_PASS_API_KEY",
        label: "AI Gateway API key",
        runtimes: ["codex-sdk", "pi-coding-agent"],
        description:
          "From the Vercel team that has the pass. Turn on “Restrict to Token Pass only” when you create it: with any other key, runs are billed to the team's AI Gateway credits once the pass is used up.",
        placeholder: "vck_…",
      },
    ],
    replaces: ["VERCEL_TOKEN_PASS_API_KEY"],
  },
] as const satisfies readonly ModelProviderDefinition[];

export type ModelSecretName = (typeof MODEL_PROVIDERS)[number]["secrets"][number]["name"];

export const MODEL_SECRET_NAMES: readonly ModelSecretName[] = MODEL_PROVIDERS.flatMap((provider) =>
  provider.secrets.map((secret) => secret.name)
);

export const isModelSecretName = (value: unknown): value is ModelSecretName =>
  typeof value === "string" && (MODEL_SECRET_NAMES as readonly string[]).includes(value);

/** Whether the secret is for a service at a URL the user gives (`ModelSecretDefinition.endpoint`). */
export const isEndpointSecret = (name: string): boolean =>
  MODEL_PROVIDERS.some((provider) =>
    provider.secrets.some((secret) => secret.name === name && "endpoint" in secret && secret.endpoint)
  );

/** The provider a secret belongs to, by `ModelProviderDefinition.id`. */
export const providerOfSecret = (name: ModelSecretName): string =>
  MODEL_PROVIDERS.find((provider) => provider.secrets.some((secret) => secret.name === name))!.id;

/** The known service the secret is for. Like a user's own endpoint's, it goes with the request, not into the environment. */
export const serviceOfSecret = (name: ModelSecretName): ModelService | undefined => modelService(providerOfSecret(name));

/** Whether `runtime` (a `RuntimeInfo.id`) can sign in to its provider with the secret. */
export const runtimeTakesSecret = (runtime: string, name: ModelSecretName): boolean =>
  MODEL_PROVIDERS.some((provider) =>
    provider.secrets.some(
      (secret) => secret.name === name && (secret.runtimes as readonly string[]).includes(runtime)
    )
  );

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

/** Longest label accepted. */
export const MODEL_SECRET_LABEL_LIMIT = 60;

/**
 * How a run's secret is chosen when its provider has several:
 *
 * - `round-robin`: share the runs out so that all plans stay about equally used.
 * - `in-order`: use the first one until its plan is used up, then the next.
 *
 * Either way a plan with room comes before a key that bills per token, and a
 * used-up plan is only tried when nothing else is left.
 */
export const MODEL_SECRET_STRATEGIES = ["round-robin", "in-order"] as const;

export type ModelSecretStrategy = (typeof MODEL_SECRET_STRATEGIES)[number];

export const isModelSecretStrategy = (value: unknown): value is ModelSecretStrategy =>
  typeof value === "string" && (MODEL_SECRET_STRATEGIES as readonly string[]).includes(value);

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
  id: string;
  name: ModelSecretName;
  /** Tells the provider's secrets apart: the user's own, or one like "API key 2". */
  label: string;
  /** The value's last 4 characters. Empty for an endpoint without a key. */
  hint: string;
  /** False when the value can't be decrypted with the current key. */
  readable: boolean;
  updatedAt: string;
  /** For an endpoint's secret, a known service's too: where it is, and what reading its models led to. */
  endpoint?: ModelEndpoint & {
    /** How many models it offered when they were last read. Null: they weren't yet. */
    models: number | null;
    /** Why they couldn't be read the last time. */
    error: string | null;
  };
};

/** Response of `GET /api/account/model-secrets`: the signed-in user's secrets. */
export type ModelSecretList = {
  /** By provider in catalog order, then in the order they were added, which `in-order` follows. */
  secrets: ModelSecret[];
  strategy: ModelSecretStrategy;
  /** Secrets are encrypted with the built-in development key. */
  developmentKey: boolean;
};

/** Body of `POST /api/account/model-secrets`. Without a label it gets one. `endpoint` is for a service at a URL of the user's. */
export type AddModelSecretInput = { name: ModelSecretName; value: string; label?: string; endpoint?: ModelEndpoint };

/**
 * Body of `PATCH /api/account/model-secrets/:id`: what to change. Another base
 * URL needs the value again, so a stored key only ever goes where it was
 * entered for.
 */
export type UpdateModelSecretInput = { value?: string; label?: string; endpoint?: ModelEndpoint };

/** Body of `PATCH /api/account/model-secrets`. */
export type ModelSecretSettingsInput = { strategy: ModelSecretStrategy };

/** The secrets a run gets, one per variable name. */
export type ModelSecretValues = Partial<Record<ModelSecretName, string>>;

/** A secret a run may sign in with. */
export type ModelSecretChoice = {
  /** `ModelSecret.id`. */
  id: string;
  name: ModelSecretName;
  label: string;
  value: string;
  /** For an endpoint's secret: where the run's model is, and what the endpoint said about its size. */
  endpoint?: ModelEndpoint & EndpointModelLimits;
};
