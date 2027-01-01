// OpenAI-compatible endpoints: services that speak OpenAI's inference API at a
// URL of their own (OpenRouter, Groq, vLLM, Ollama, a company's gateway, …). A
// user adds one as a model secret: its base URL, which of OpenAI's APIs it
// speaks, and its key, if it wants one.
//
// Unlike the other providers' keys, two endpoints aren't interchangeable: each
// URL is a provider of its own, with its own models. In the runtime catalog
// the URL is `RuntimeModel.provider`, and a model's id is the URL and the
// endpoint's own id for it (`endpointModelId`), so the same model at two
// endpoints, or at OpenAI, stays apart. Keys for the same URL share its runs
// like any provider's.
//
// A few services are known here (`MODEL_SERVICES`). They are model providers
// with a name, of which a user only enters the key; everything after that is
// the same, with the provider's id in place of the URL.
//
// The runner reads what models an endpoint has, because it calls the endpoint
// from where the agents run. The backend keeps the answer with the secret, so
// only its owner's catalog has them. No dependencies: safe to import anywhere.

/**
 * - `responses`: OpenAI's Responses API. Codex speaks nothing else; Pi does too.
 * - `chat-completions`: the older API, which more services have. Pi only.
 */
export const MODEL_ENDPOINT_APIS = ["responses", "chat-completions"] as const;

export type ModelEndpointApi = (typeof MODEL_ENDPOINT_APIS)[number];

export const isModelEndpointApi = (value: unknown): value is ModelEndpointApi =>
  typeof value === "string" && (MODEL_ENDPOINT_APIS as readonly string[]).includes(value);

/** Where a service is and what it speaks. */
export type ModelEndpoint = {
  /** As `parseBaseUrl` gives it: no slash at the end, e.g. "https://openrouter.ai/api/v1". */
  baseUrl: string;
  api: ModelEndpointApi;
};

/** Whether `runtime` (a `RuntimeInfo.id`) can call an endpoint that speaks `api`. */
export const runtimeTakesEndpoint = (runtime: string, api: ModelEndpointApi): boolean =>
  runtime === "pi-coding-agent" || (runtime === "codex-sdk" && api === "responses");

/** A service with OpenAI's API that is a model provider by name: its address and its peculiarities. */
export type ModelService = ModelEndpoint & {
  name: string;
  /** The header it wants the conversation's id in, the same one for all of its requests. */
  sessionHeader?: string;
  /**
   * The models the user's plan covers, for a key the service lists many more
   * to. A key that is only good for the plan is listed just those, and then
   * the service's list counts (`EndpointReport.planOnly`).
   */
  models?: readonly string[];
};

/** By the id of their provider in `MODEL_PROVIDERS`. */
export const MODEL_SERVICES = {
  // https://commandcode.ai/docs/provider
  "command-code": {
    name: "Command Code",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    api: "responses",
    // Without it, requests on a plan are refused (`session_id_required`).
    sessionHeader: "CommandCode-Session-Id",
  },
  // https://vercel.com/docs/ai-gateway/token-pass
  "vercel-token-pass": {
    name: "Vercel Token Pass",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    api: "responses",
    // To a standard key the AI Gateway lists hundreds of models and doesn't say
    // which ones the pass covers; the others bill the team's credits. This is
    // the docs' list of 2026-12-17, for those keys only. A Token Pass key is
    // listed what the pass covers, also what the docs leave out (fast variants).
    models: [
      "amazon/ergo-1.0",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-1017",
      "deepseek/deepseek-v4.1-flash-1214",
      "moonshotai/kimi-k3",
      "moonshotai/kimi-k3.1-pro",
      "zai/glm-5.3",
      "zai/glm-5.3-flash",
      "zai/glm-5.4",
    ],
  },
} as const satisfies Record<string, ModelService>;

/** The service with this provider id, or at this base URL when a user entered it themselves. */
export const modelService = (provider: string): ModelService | undefined =>
  Object.entries<ModelService>(MODEL_SERVICES).find(([id, { baseUrl }]) => id === provider || baseUrl === provider)?.[1];

/** The reasoning efforts of OpenAI's APIs, shallowest to deepest; `none` turns reasoning off. */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** What an endpoint says about a model's size, in tokens, and its efforts. Absent when it doesn't say. */
export type EndpointModelLimits = {
  contextWindow?: number;
  maxOutputTokens?: number;
  /** The efforts a request may ask for, in the order of `REASONING_EFFORTS`. Never empty. */
  efforts?: ReasoningEffort[];
};

/** `values` that are efforts, in order and once each; undefined when there is none. */
export function parseEfforts(values: unknown): ReasoningEffort[] | undefined {
  const efforts = Array.isArray(values) ? REASONING_EFFORTS.filter((effort) => values.includes(effort)) : [];
  return efforts.length ? efforts : undefined;
}

/**
 * The choice of levels `runtime` has for an endpoint's model with these
 * efforts, by its own names: Pi calls them thinking, and no thinking "off".
 * Without a default: unless one is chosen nothing is asked for, and the model
 * decides.
 */
export function endpointThinking(
  runtime: string,
  efforts: readonly ReasoningEffort[] | undefined
): { kind: "effort" | "thinking"; levels: string[] } | undefined {
  if (!efforts?.length) return undefined;
  if (runtime !== "pi-coding-agent") return { kind: "effort", levels: [...efforts] };
  return { kind: "thinking", levels: efforts.map((effort) => (effort === "none" ? "off" : effort)) };
}

/** A model an endpoint offers, by the endpoint's own id. */
export type EndpointModel = {
  id: string;
  name: string;
  /** The APIs it can be called with, when the endpoint says it isn't all of them. */
  apis?: ModelEndpointApi[];
} & EndpointModelLimits;

/**
 * The API `runtime` calls a model with at an endpoint that speaks `api`: that
 * one, or the one the endpoint has the model on. Undefined when it can't call it.
 */
export function modelApi(
  runtime: string,
  api: ModelEndpointApi,
  model: Pick<EndpointModel, "apis"> | undefined
): ModelEndpointApi | undefined {
  const has = !model?.apis?.length || model.apis.includes(api) ? api : model.apis[0];
  return runtimeTakesEndpoint(runtime, has) ? has : undefined;
}

/**
 * How much a runner makes of an endpoint's list. Raise it when it reads
 * something more, so that the lists kept from older runners are read again.
 * 2: a plan's own list (`planOnly`) and a model's efforts.
 */
export const ENDPOINT_READER = 2;

/** What reading an endpoint's models led to: the last list, and why a later read failed. */
export type EndpointCatalog = {
  models: EndpointModel[];
  error?: string;
  /** The `ENDPOINT_READER` of the runner that read `models`. Absent for 1. */
  reader?: number;
};

/** An endpoint whose models the runner reads: `id` is the model secret's, `apiKey` empty without a key. */
export type AssignedEndpoint = { id: string; baseUrl: string; apiKey: string };

/** The runner's answer to an `AssignedEndpoint`. The URL tells whether the secret changed since. */
export type EndpointReport = {
  id: string;
  baseUrl: string;
  /** The runner's `ENDPOINT_READER`. Absent for 1. */
  reader?: number;
} & (
  | {
      models: EndpointModel[];
      /** The key is only good for a plan, and these are all of the plan's models (`ModelService.models`). */
      planOnly?: true;
    }
  | { error: string }
);

/** Most models kept of one endpoint, longest model id and longest error. */
export const ENDPOINT_LIMITS = { baseUrl: 500, models: 1_000, modelId: 200, error: 300 } as const;

/**
 * The catalog's id for an endpoint's model: its provider, which is the base URL
 * or a known service's id, and the endpoint's own id for it. For example
 * "https://openrouter.ai/api/v1#z-ai/glm-5.3" or "command-code#zai-org/GLM-5.3".
 */
export const endpointModelId = (provider: string, model: string): string => `${provider}#${model}`;

/** The parts of an `endpointModelId`, or null for any other model's id. Neither kind of provider has a "#". */
export function parseEndpointModelId(id: string): { provider: string; model: string } | null {
  const [, provider, model] = /^([^#]+)#(.+)$/.exec(id) ?? [];
  return provider && endpointName(provider) ? { provider, model } : null;
}

/** An endpoint's name for people: the service's, or its URL without the scheme. Null for another provider's id. */
export const endpointName = (provider: string): string | null =>
  Object.hasOwn(MODEL_SERVICES, provider)
    ? MODEL_SERVICES[provider as keyof typeof MODEL_SERVICES].name
    : (/^https?:\/\/(.+)$/.exec(provider)?.[1] ?? null);

/** What people paste from a provider's examples instead of the base URL. */
const OPERATION = /\/(chat\/completions|completions|responses|models)$/;

/** The base URL a user entered, in the one form it is stored and compared in, or what is wrong with it. */
export function parseBaseUrl(value: unknown): { baseUrl: string } | { problem: string } {
  const example = "Enter the whole base URL, such as https://openrouter.ai/api/v1.";
  if (typeof value !== "string" || !value.trim()) return { problem: example };
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { problem: example };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { problem: example };
  if (url.username || url.password) return { problem: "Put the key in its own field, not in the base URL." };
  if (url.search || url.hash) return { problem: "The base URL can't have a part after ? or #." };
  const path = url.pathname.replace(/\/+$/, "");
  const operation = OPERATION.exec(path)?.[0];
  if (operation) return { problem: `Leave "${operation}" out of the base URL; the agents add it.` };
  const baseUrl = `${url.origin}${path}`;
  if (baseUrl.length > ENDPOINT_LIMITS.baseUrl) return { problem: "The base URL is too long." };
  return { baseUrl };
}
