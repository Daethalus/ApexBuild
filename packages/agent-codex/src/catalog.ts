// The models this runtime can reach, and which provider serves a run's model.
//
// Two providers:
// - OpenAI (the built-in Codex provider): an API key (`OPENAI_API_KEY`) or a
//   ChatGPT sign-in (`CODEX_AUTH_JSON`, the auth.json `codex login` writes).
//   Its catalog is Codex's own, pinned here with the reasoning levels each
//   model accepts.
// - OpenCode Go: an OpenAI-compatible Responses endpoint configured as a
//   custom provider (`OPENCODE_API_KEY`). Its catalog is read from
//   `GET /inference/go/v1/models` and cached; the endpoint is cached for ten
//   minutes, so the runner's minute-by-minute discovery doesn't hammer it.
//
// A model id both providers serve runs on OpenAI when OpenAI credentials are
// configured, like Pi prefers Anthropic, so an agent that picks GPT keeps it
// on the subscription or API account; Go serves the models only it has.
//
// A model at one of the user's own endpoints isn't listed or chosen here: the
// run says so and brings the endpoint with it (`AgentRequest.endpoint`).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { Codex } from "@openai/codex-sdk";

import type { RuntimeModel, RuntimeThinking } from "@apex/protocol/agents";

/** The reasoning level a run uses when the agent didn't choose one. */
export const DEFAULT_EFFORT = "medium";

/**
 * Codex's model catalog for the OpenAI provider: ids, display names and the
 * reasoning levels each accepts, without `ultra` (automatic task delegation)
 * and `persistent` (a 24-hour budget), which don't fit a run's time limit.
 */
const OPENAI_CATALOG: readonly { id: string; name: string; levels: readonly string[] }[] = [
  { id: "gpt-6.3-astra", name: "GPT-6.3-Astra", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6.2-astra", name: "GPT-6.2-Astra", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6-astra", name: "GPT-6-Astra", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6.1-sol", name: "GPT-6.1-Sol", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6-sol", name: "GPT-6-Sol", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6-luna", name: "GPT-6-Luna", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-5.6-sol", name: "GPT-5.6-Sol", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-5.6-terra", name: "GPT-5.6-Terra", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-5.6-luna", name: "GPT-5.6-Luna", levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-5.5", name: "GPT-5.5", levels: ["low", "medium", "high", "xhigh"] },
];

const OPENAI_IDS = new Set(OPENAI_CATALOG.map((model) => model.id));

/**
 * Go's models, for when the models endpoint can't be read. Kept short: the
 * endpoint is authoritative and this only bridges a network hiccup.
 */
const GO_FALLBACK: readonly { id: string; name: string }[] = [
  { id: "kimi-k3", name: "Kimi K3" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
  { id: "glm-5.3", name: "GLM 5.3" },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  { id: "qwen3.8-max", name: "Qwen3.8 Max" },
  { id: "qwen3.8-flash", name: "Qwen3.8 Flash" },
  { id: "minimax-m3", name: "MiniMax M3" },
  { id: "mistral-large-4", name: "Mistral Large 4" },
  { id: "grok-4.7", name: "Grok 4.7" },
  { id: "step-5", name: "Step 5" },
];

/** A Go model as the catalog uses it. */
export type GoModel = { id: string; name: string; levels: string[]; context?: number };

const GO_BASE_URL = () =>
  process.env.APEX_CODEX_GO_BASE_URL?.trim() || "https://opencode.ai/inference/go/openai/v1";
const GO_MODELS_URL = () =>
  process.env.APEX_CODEX_GO_MODELS_URL?.trim() || "https://opencode.ai/inference/go/v1/models";

/** The base URL a Go run's provider config uses. */
export const goBaseUrl = GO_BASE_URL;

/** Called once per failed catalog read at most, so a report doesn't repeat it every minute. */
let lastCatalogError = "";
function catalogError(message: string) {
  if (message === lastCatalogError) return;
  lastCatalogError = message;
  console.error(`[codex] ${message}`);
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const level = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 32;

const numberOf = (value: unknown): number | undefined => {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * The chat models of a `GET /inference/go/v1/models` answer. Free-tier models
 * are left out: other harnesses get a 403 for them, Go key or not.
 */
export function parseGoModels(body: unknown): GoModel[] {
  const data = record(body)?.data;
  if (!Array.isArray(data)) return [];
  const models: GoModel[] = [];
  for (const entry of data) {
    const item = record(entry);
    if (!item || typeof item.id !== "string" || !item.id) continue;
    if (typeof item.type === "string" && item.type !== "chat") continue;
    if (/-free$/i.test(item.id)) continue;
    const capabilities = record(item.capabilities);
    const reasoning = record(capabilities?.reasoning);
    const levels =
      reasoning?.supported === false || !Array.isArray(reasoning?.effort)
        ? []
        : reasoning.effort.filter(level);
    const context = numberOf(record(item.limit)?.context);
    models.push({
      id: item.id,
      name: typeof item.name === "string" && item.name.trim() ? item.name : item.id,
      levels,
      ...(context !== undefined && { context }),
    });
  }
  return models;
}

/** An OpenAI model's levels, or undefined when it isn't in the pinned catalog. */
export function openAiLevels(id: string): string[] | undefined {
  return OPENAI_CATALOG.find((model) => model.id === id)?.levels.slice();
}

const thinking = (levels: string[]): RuntimeThinking | undefined => {
  if (!levels.length) return undefined;
  return {
    kind: "effort",
    levels,
    defaultLevel: levels.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : levels[0],
  };
};

/**
 * The `codex` binary to start instead of the one the SDK finds in
 * `node_modules`: a packaged app can't start one from inside its asar archive
 * and says where the unpacked copy is with `APEX_CODEX_PATH`.
 */
export const codexPath = (): string | undefined => process.env.APEX_CODEX_PATH?.trim() || undefined;

/** The Codex binary a run starts: `codexPath()`, or the one the SDK finds. */
export function codexBinary(): string {
  const file = codexPath();
  if (file) return file;
  // The SDK keeps what it found to itself.
  const { exec } = new Codex() as unknown as { exec?: { executablePath?: unknown } };
  if (typeof exec?.executablePath !== "string") throw new Error("The Codex SDK doesn't say where its binary is.");
  return exec.executablePath;
}

/** Whether the Codex binary this runtime drives is installed for this platform. */
export function codexInstalled(): boolean {
  try {
    const file = codexPath();
    // Resolves the platform package and its binary, exactly as a run does.
    if (!file) new Codex();
    else if (!existsSync(file)) throw new Error(`there is no ${file}`);
    return true;
  } catch (err) {
    catalogError(
      `Codex isn't installed for this platform; its runtimes report no models (${err instanceof Error ? err.message : String(err)}).`
    );
    return false;
  }
}

/** Whether the worker has OpenAI credentials Codex can use. */
export function openAiConfigured(): boolean {
  if (process.env.OPENAI_API_KEY?.trim() || process.env.CODEX_API_KEY?.trim()) return true;
  if (process.env.CODEX_AUTH_JSON?.trim()) return true;
  if (process.env.CODEX_ACCESS_TOKEN?.trim()) return true;
  return existsSync(path.join(process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex"), "auth.json"));
}

/** Whether the worker has an OpenCode Go key. */
export const goConfigured = () => Boolean(process.env.OPENCODE_API_KEY?.trim());

/** What a catalog read is cached by: the key and the endpoint it was read from. */
const cacheKey = () => `${process.env.OPENCODE_API_KEY?.trim() ?? ""}|${GO_MODELS_URL()}`;

type Cache = { key: string; at: number; models: GoModel[] };
const CACHE_MS = 10 * 60_000;
let cache: Cache | undefined;

/**
 * Go's chat models, read with `OPENCODE_API_KEY` from the models endpoint and
 * cached for ten minutes. A failed read falls back to the last answer, then
 * to the short fallback list: a run can still start from the catalog the
 * backend already offered.
 */
export async function goModels(): Promise<GoModel[]> {
  const apiKey = process.env.OPENCODE_API_KEY?.trim();
  if (!apiKey) return [];
  const key = cacheKey();
  if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.models;
  try {
    const response = await fetch(GO_MODELS_URL(), {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401) {
      // A key the gateway doesn't accept: offer no Go models rather than a
      // list every run would fail on.
      catalogError("OpenCode Go refused the API key (401); no Go models are listed.");
      cache = { key, at: Date.now(), models: [] };
      return [];
    }
    if (!response.ok) throw new Error(`the models endpoint answered ${response.status}`);
    const body: unknown = await response.json();
    if (!Array.isArray(record(body)?.data)) throw new Error("the models endpoint's answer isn't a model list");
    const models = parseGoModels(body);
    cache = { key, at: Date.now(), models };
    return models;
  } catch (err) {
    catalogError(`Couldn't read OpenCode Go's models: ${err instanceof Error ? err.message : String(err)}`);
    if (cache?.key === key) return cache.models;
    return GO_FALLBACK.map((model) => ({ ...model, levels: [] }));
  }
}

/** A Go model from the last catalog read, without touching the network. */
function cachedGoModel(id: string): GoModel | undefined {
  return cache && cache.key === cacheKey() ? cache.models.find((model) => model.id === id) : undefined;
}

/**
 * Every model this runtime offers here: OpenAI's when configured, then Go's,
 * each with the provider `selectProvider` sends it to.
 */
export async function listModels(): Promise<RuntimeModel[]> {
  if (!codexInstalled()) return [];
  const models: RuntimeModel[] = [];
  if (openAiConfigured()) {
    for (const model of OPENAI_CATALOG) {
      models.push({ id: model.id, name: model.name, provider: "openai", thinking: thinking([...model.levels]) });
    }
  }
  if (goConfigured()) {
    const listed = new Set(models.map((model) => model.id));
    for (const model of await goModels()) {
      if (listed.has(model.id)) continue;
      listed.add(model.id);
      models.push({ id: model.id, name: model.name, provider: "opencode-go", thinking: thinking(model.levels) });
    }
  }
  return models;
}

/** The provider that serves a run's model. */
export type ProviderChoice = { id: "openai" | "opencode-go" | "openai-compatible"; context?: number };

/**
 * Which provider runs `id` here. OpenAI wins a shared id when it has
 * credentials; a model only Go lists goes to Go. Without any credential the
 * run fails up front, before the reply, so the agent's next model is tried.
 */
export async function selectProvider(id: string): Promise<ProviderChoice | undefined> {
  const openai = openAiConfigured();
  if (openai && OPENAI_IDS.has(id)) return { id: "openai" };
  if (goConfigured()) {
    // Only the last catalog read: a run never waits on the models endpoint.
    const go = cachedGoModel(id);
    if (go?.context !== undefined) return { id: "opencode-go", context: go.context };
    // The agent picked it from the reported Go catalog, or Go can translate
    // an OpenAI id; either way, Go is the provider.
    if (!OPENAI_IDS.has(id)) return { id: "opencode-go" };
  }
  if (openai) return { id: "openai" };
  // Go serves any model its gateway translates, including OpenAI ids an agent
  // saved before it ran on a Go-only worker.
  if (goConfigured()) return { id: "opencode-go" };
  return undefined;
}

/** The reasoning levels `id` accepts here, when a catalog knows them. */
export async function levelsFor(id: string, provider: ProviderChoice): Promise<string[]> {
  if (provider.id === "openai") return openAiLevels(id) ?? [];
  // An endpoint's list doesn't say, so its models run at their own default.
  if (provider.id === "openai-compatible") return [];
  return cachedGoModel(id)?.levels ?? [];
}
