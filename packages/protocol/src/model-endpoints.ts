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

/** What an endpoint says about a model's size, in tokens. Absent when it doesn't say. */
export type EndpointModelLimits = { contextWindow?: number; maxOutputTokens?: number };

/** A model an endpoint offers, by the endpoint's own id. */
export type EndpointModel = { id: string; name: string } & EndpointModelLimits;

/** What reading an endpoint's models led to: the last list, and why a later read failed. */
export type EndpointCatalog = { models: EndpointModel[]; error?: string };

/** An endpoint whose models the runner reads: `id` is the model secret's, `apiKey` empty without a key. */
export type AssignedEndpoint = { id: string; baseUrl: string; apiKey: string };

/** The runner's answer to an `AssignedEndpoint`. The URL tells whether the secret changed since. */
export type EndpointReport = { id: string; baseUrl: string } & ({ models: EndpointModel[] } | { error: string });

/** Most models kept of one endpoint, longest model id and longest error. */
export const ENDPOINT_LIMITS = { baseUrl: 500, models: 1_000, modelId: 200, error: 300 } as const;

/** The catalog's id for an endpoint's model, e.g. "https://openrouter.ai/api/v1#z-ai/glm-5.3". */
export const endpointModelId = (baseUrl: string, model: string): string => `${baseUrl}#${model}`;

/** The parts of an `endpointModelId`, or null for any other model's id. A base URL has no "#". */
export function parseEndpointModelId(id: string): { baseUrl: string; model: string } | null {
  const match = /^(https?:\/\/[^#]+)#(.+)$/.exec(id);
  return match ? { baseUrl: match[1], model: match[2] } : null;
}

/** An endpoint's name for people: its URL without the scheme, or null for another provider's id. */
export const endpointName = (provider: string): string | null =>
  /^https?:\/\/(.+)$/.exec(provider)?.[1] ?? null;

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
