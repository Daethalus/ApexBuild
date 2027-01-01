// The user's OpenAI-compatible endpoints (`@apex/protocol/model-endpoints`):
// what models each has, for the model report, and what a runtime needs to call
// the one a run's model is at. The backend never calls an endpoint itself: only
// the runner is where the agents are, so what it can reach is what they can.
import type { RequestEndpoint } from "@apex/agent";
import {
  type AssignedEndpoint,
  ENDPOINT_LIMITS,
  ENDPOINT_READER,
  type EndpointModel,
  endpointName,
  type EndpointReport,
  MODEL_ENDPOINT_APIS,
  type ModelEndpointApi,
  modelService,
  parseEfforts,
  parseEndpointModelId,
  type ReasoningEffort,
} from "@apex/protocol/model-endpoints";
import type { ModelSecretChoice } from "@apex/protocol/model-secrets";
import type { AssignedRuntime } from "@apex/protocol/runner";

import { redactText } from "./redact.ts";

/** A run reports its models every minute; its endpoints are asked this often. */
const FRESH_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};

/** The first of `values` that is a token count. */
const tokens = (...values: unknown[]): number | undefined =>
  values.find((value): value is number => Number.isSafeInteger(value) && (value as number) > 0);

/** What services call the models an agent can't talk to, where they say what kind a model is. */
const NOT_CHAT = new Set(["embedding", "embeddings", "image", "audio", "video", "rerank", "moderation", "transcribe"]);

const canChat = (item: Json): boolean => {
  if (typeof item.type === "string" && NOT_CHAT.has(item.type.toLowerCase())) return false;
  const output = record(item.architecture).output_modalities;
  return !Array.isArray(output) || output.includes("text");
};

/** Where each API is under a base URL. */
const API_PATHS: Record<ModelEndpointApi, string> = { responses: "/responses", "chat-completions": "/chat/completions" };

/**
 * The APIs an agent can call the model with, when the service says so, as
 * Command Code does: `["/chat/completions", "/messages"]`. None for a model it
 * only has on another company's API. Undefined when it doesn't say.
 */
function apisOf({ supported_endpoints }: Json): ModelEndpointApi[] | undefined {
  if (!Array.isArray(supported_endpoints)) return undefined;
  const paths = supported_endpoints.filter((path): path is string => typeof path === "string" && path.startsWith("/"));
  return paths.length ? MODEL_ENDPOINT_APIS.filter((api) => paths.some((path) => path.endsWith(API_PATHS[api]))) : undefined;
}

/** The efforts a model has, as the AI Gateway says it: `[{ type: "toggle" }, { type: "effort", values: ["none", "low"] }]`. */
function effortsOf({ reasoning_options }: Json): ReasoningEffort[] | undefined {
  if (!Array.isArray(reasoning_options)) return undefined;
  return parseEfforts(reasoning_options.map(record).find(({ type }) => type === "effort")?.values);
}

/**
 * The models of a `GET /models` answer, or null when it isn't a list of models.
 * OpenAI's own has nothing but ids. Services add a name and sizes under names of
 * their own: OpenRouter's and Together's `context_length`, Groq's
 * `context_window`, vLLM's `max_model_len`, Mistral's `max_context_length`,
 * DeepInfra's `metadata.context_length`.
 */
export function parseEndpointModels(body: unknown): EndpointModel[] | null {
  // Together answers with the list itself.
  const list = Array.isArray(body) ? body : record(body).data;
  if (!Array.isArray(list)) return null;
  const models = new Map<string, EndpointModel>();
  for (const entry of list) {
    const item = record(entry);
    const { id } = item;
    if (typeof id !== "string" || !id || id.length > ENDPOINT_LIMITS.modelId || models.has(id) || !canChat(item)) continue;
    const apis = apisOf(item);
    if (apis?.length === 0) continue;
    const name = [item.name, item.display_name].find((value): value is string => typeof value === "string" && !!value.trim());
    const best = record(item.top_provider);
    const contextWindow = tokens(
      item.context_length,
      item.context_window,
      item.max_model_len,
      item.max_context_length,
      record(item.metadata).context_length
    );
    const maxOutputTokens = tokens(best.max_completion_tokens, item.max_completion_tokens, item.max_output_tokens);
    const efforts = effortsOf(item);
    models.set(id, {
      id,
      name: (name ?? id).trim().slice(0, ENDPOINT_LIMITS.modelId),
      ...(apis && apis.length < MODEL_ENDPOINT_APIS.length && { apis }),
      ...(contextWindow && { contextWindow }),
      ...(maxOutputTokens && { maxOutputTokens }),
      ...(efforts && { efforts }),
    });
    if (models.size === ENDPOINT_LIMITS.models) break;
  }
  return [...models.values()];
}

/** Why a request got no answer: `fetch` only says "fetch failed" and keeps the reason in its cause. */
function reason(err: unknown): string {
  if (err instanceof Error && err.name === "TimeoutError") return `it didn't answer within ${TIMEOUT_MS / 1000} seconds`;
  const { cause } = err as { cause?: { code?: unknown; message?: unknown } };
  return String(cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : err));
}

type ModelsRead = { models: EndpointModel[]; planOnly?: true } | { error: string };

async function readModels({ baseUrl, apiKey }: AssignedEndpoint): Promise<ModelsRead> {
  const url = `${baseUrl}/models`;
  const ask = (key: string) =>
    fetch(url, {
      headers: { accept: "application/json", ...(key && { authorization: `Bearer ${key}` }) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  /** The service lists more models than a plan covers, and anybody may see them all. */
  const listsMore = !!modelService(baseUrl)?.models;
  let response: Response;
  let body: unknown;
  /** The answer is what the service lists to this key. */
  let own = !!apiKey;
  try {
    response = await ask(apiKey);
    // A key that is only good for a plan's models may not be allowed to list
    // them all. Anybody can, and a wrong key is a 401.
    if (response.status === 403 && listsMore) {
      response = await ask("");
      own = false;
    }
    // An error page or an empty body has no list either.
    body = await response.json().catch(() => undefined);
  } catch (err) {
    const { hostname } = new URL(baseUrl);
    const here = hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.");
    return {
      error: `Couldn't reach ${url} from where the agents run: ${reason(err)}.${
        here ? " In a container, this address is the container itself, not the computer it runs on." : ""
      }`,
    };
  }
  if (response.status === 401 || response.status === 403) {
    return { error: apiKey ? `The service refused the key (${response.status}).` : `The service wants a key (${response.status}).` };
  }
  if (!response.ok) return { error: `${url} answered ${response.status}. Check the base URL.` };
  const models = parseEndpointModels(body);
  if (!models) return { error: `${url} didn't answer with a list of models. Check the base URL.` };
  if (!models.length) return { error: "The service lists no models an agent can use." };
  if (!listsMore || !own) return { models };
  // A key for a plan is listed a few of them, any other all. Not compared one by
  // one: the two lists may be of different ages.
  const all = await ask("").then(
    async (answer) => (answer.ok ? parseEndpointModels(await answer.json().catch(() => undefined)) : null),
    () => null
  );
  return all && models.length < all.length / 2 ? { models, planOnly: true } : { models };
}

/** Reads `endpoints` for the model report, each at most once in `FRESH_MS` unless it failed. */
export function endpointReader(endpoints: readonly AssignedEndpoint[]): () => Promise<EndpointReport[]> {
  const read = new Map<string, { at: number; report: EndpointReport }>();
  return () =>
    Promise.all(
      endpoints.map(async (endpoint) => {
        const last = read.get(endpoint.id);
        if (last && Date.now() - last.at < FRESH_MS) return last.report;
        const { id, baseUrl } = endpoint;
        const result = await readModels(endpoint);
        if ("error" in result) {
          return { id, baseUrl, reader: ENDPOINT_READER, error: redactText(result.error).slice(0, ENDPOINT_LIMITS.error) };
        }
        const report = { id, baseUrl, reader: ENDPOINT_READER, ...result };
        read.set(id, { at: Date.now(), report });
        return report;
      })
    );
}

/**
 * What `runtime` needs to call its model with `secret` in the session
 * `sessionId`, when the model is at an endpoint; undefined for any other
 * provider's. An error when the user has no secret for the endpoint any more:
 * nothing else could serve its model.
 */
export function requestEndpoint(
  { model }: Pick<AssignedRuntime, "model">,
  secret: ModelSecretChoice | undefined,
  sessionId: string
): RequestEndpoint | { error: string } | undefined {
  const at = parseEndpointModelId(model.id);
  if (!at) return undefined;
  if (!secret?.endpoint) {
    return {
      error: `There is no secret this runtime can use for ${endpointName(at.provider)}. Check it in Settings → Model secrets.`,
    };
  }
  const service = modelService(at.provider);
  return {
    ...secret.endpoint,
    apiKey: secret.value,
    model: at.model,
    ...(service && { service: service.name }),
    ...(service?.sessionHeader && { headers: { [service.sessionHeader]: sessionId } }),
  };
}
