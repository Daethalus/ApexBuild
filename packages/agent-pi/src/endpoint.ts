// A model at one of the user's own OpenAI-compatible endpoints
// (`AgentRequest.endpoint`), as Pi knows it: a provider with that one model,
// registered for the run.
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { RequestEndpoint } from "@apex/agent";
import { REASONING_EFFORTS } from "@apex/protocol/model-endpoints";

const PROVIDER = "openai-compatible";

/** What Pi assumes about a custom model itself, for an endpoint that doesn't say. */
const CONTEXT_WINDOW = 128_000;
const MAX_OUTPUT_TOKENS = 16_384;

/** Pi's name for an effort. */
const levelOf = (effort: string) => (effort === "none" ? "off" : effort);

/** Pi's client doesn't work without a key; a service that takes none ignores it. */
const NO_KEY = "none";

/**
 * Register the endpoint's model in `modelRuntime` and return it. `thinking`:
 * the level the agent was given, if any.
 */
export async function endpointModel(modelRuntime: ModelRuntime, endpoint: RequestEndpoint, thinking?: string) {
  const { efforts } = endpoint;
  const asked = efforts?.some((effort) => levelOf(effort) === thinking);
  const contextWindow = endpoint.contextWindow ?? CONTEXT_WINDOW;
  modelRuntime.registerProvider(PROVIDER, {
    name: endpoint.service ?? "OpenAI-compatible API",
    baseUrl: endpoint.baseUrl,
    api: endpoint.api === "responses" ? "openai-responses" : "openai-completions",
    ...(endpoint.headers && { headers: endpoint.headers }),
    models: [
      {
        id: endpoint.model,
        name: endpoint.model,
        // Without a level, what the model does by default: many services refuse
        // a parameter they don't know, and Pi would ask for a level of its own.
        reasoning: !!asked,
        ...(asked && {
          thinkingLevelMap: Object.fromEntries(
            REASONING_EFFORTS.map((effort) => [levelOf(effort), efforts!.includes(effort) ? effort : null])
          ),
        }),
        input: ["text"],
        // Not known. The run reports no cost.
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens: Math.min(endpoint.maxOutputTokens ?? MAX_OUTPUT_TOKENS, contextWindow),
        // The rest Pi knows by the URL of the services it knows.
        compat:
          endpoint.api === "responses"
            ? // Without a limit of the service's own, the reply isn't cut at a guessed one.
              { supportsMaxOutputTokens: endpoint.maxOutputTokens !== undefined }
            : { supportsStore: false, ...(asked && { supportsReasoningEffort: true, thinkingFormat: "openai" as const }) },
      },
    ],
  });
  // Not as the provider's `apiKey`, where "$" and "!" have a meaning.
  await modelRuntime.setRuntimeApiKey(PROVIDER, endpoint.apiKey || NO_KEY);
  return modelRuntime.getModel(PROVIDER, endpoint.model);
}
