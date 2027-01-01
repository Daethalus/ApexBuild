// Model provider credentials of a user (Settings → Model secrets), any number
// per provider. Every run of a session the user owns can use them:
// their chats, the task sessions they start, their subagents, the workflows
// they execute and their director. Which one a run gets is decided when its
// runner fetches it (`model-secret-choice.ts`). Values are encrypted before
// they reach the database and are never returned to a browser.
import { randomUUID } from "node:crypto";

import { and, eq, isNotNull } from "drizzle-orm";

import {
  type AssignedEndpoint,
  ENDPOINT_READER,
  type EndpointCatalog,
  type EndpointReport,
  isModelEndpointApi,
  type ModelEndpoint,
  parseBaseUrl,
} from "@apex/protocol/model-endpoints";
import {
  isEndpointSecret,
  isModelSecretName,
  isModelSecretStrategy,
  MODEL_PROVIDERS,
  MODEL_SECRET_LABEL_LIMIT,
  MODEL_SECRET_VALUE_LIMIT,
  type ModelSecret,
  type ModelSecretChoice,
  type ModelSecretName,
  type ModelSecretStrategy,
  type ModelSecretValues,
  providerOfSecret,
  serviceOfSecret,
} from "@apex/protocol/model-secrets";

import { db, isUuid, type Tx } from "./db/index.ts";
import { accountModelSecrets, type AccountModelSecretRow, users } from "./db/schema.ts";
import { decryptSecret, encryptSecret, SecretError, tokenHint } from "./secrets.ts";

export class ModelSecretsError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "ModelSecretsError";
  }
}

/** More secrets than this for one provider are refused: each one's usage is read for the sidebar. */
const MAX_SECRETS_PER_PROVIDER = 20;

/** Binds a value to its secret, user and variable, so it can't be moved to another. */
const secretContext = ({ id, userId, name }: Pick<AccountModelSecretRow, "id" | "userId" | "name">) =>
  `account_model_secrets:${id}:${userId}:${name}`;

/** Whitespace and control characters: a pasted key never has them, and env values can't hold NUL. */
const INVALID_CHARACTERS = /[\s\u0000-\u001f\u007f]/;
/** In a multi-line value, everything but tab and line breaks is still refused. */
const INVALID_MULTILINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The secrets whose value is a small file's contents, not a key. */
const MULTILINE_SECRETS: ReadonlySet<string> = new Set(
  MODEL_PROVIDERS.flatMap((provider) =>
    provider.secrets.filter((secret) => "multiline" in secret && secret.multiline === true).map((secret) => secret.name)
  )
);

export const isMultilineSecret = (name: string) => MULTILINE_SECRETS.has(name);

/** Codex's auth.json: the ChatGPT sign-in or an API key it stores. */
function assertCodexAuthJson(value: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ModelSecretsError(
      "That isn't a Codex auth.json: it isn't valid JSON. Run `codex login` on your computer and paste the whole file.",
      400
    );
  }
  const data = parsed as { tokens?: unknown; OPENAI_API_KEY?: unknown } | null;
  const tokens = data && typeof data === "object" ? data.tokens : undefined;
  const tokensOk =
    tokens !== undefined &&
    tokens !== null &&
    typeof tokens === "object" &&
    (typeof (tokens as { access_token?: unknown }).access_token === "string" ||
      typeof (tokens as { refresh_token?: unknown }).refresh_token === "string");
  const keyOk = typeof data?.OPENAI_API_KEY === "string" && data.OPENAI_API_KEY.length > 0;
  if (!tokensOk && !keyOk) {
    throw new ModelSecretsError(
      "That isn't a Codex auth.json: it has no ChatGPT tokens or API key. Run `codex login` and paste the whole file.",
      400
    );
  }
}

function bodyOf(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ModelSecretsError("Invalid JSON body", 400);
  }
  return body as Record<string, unknown>;
}

/** The value to store, or a 400 with a message for the user. */
function parseSecretValue(value: unknown, name: ModelSecretName): string {
  // Some endpoints take no key.
  const optional = isEndpointSecret(name);
  if (typeof value !== "string") throw new ModelSecretsError("Enter the value.", 400);
  const trimmed = value.trim();
  if (!trimmed && !optional) throw new ModelSecretsError("Enter the value.", 400);
  if (trimmed.length > MODEL_SECRET_VALUE_LIMIT) {
    throw new ModelSecretsError("The value is too long.", 400);
  }
  if (isMultilineSecret(name)) {
    if (INVALID_MULTILINE.test(trimmed)) {
      throw new ModelSecretsError("The value contains unsupported control characters.", 400);
    }
  } else if (INVALID_CHARACTERS.test(trimmed)) {
    throw new ModelSecretsError("The value can't contain spaces or line breaks.", 400);
  }
  if (name === "CODEX_AUTH_JSON") assertCodexAuthJson(trimmed);
  return trimmed;
}

/** Where an endpoint's secret is for. Null when the body doesn't say. */
function parseEndpoint(endpoint: unknown, name: ModelSecretName): ModelEndpoint | null {
  if (endpoint === undefined) return null;
  if (!isEndpointSecret(name)) throw new ModelSecretsError("Only an OpenAI-compatible API has a base URL.", 400);
  const { baseUrl, api } = bodyOf(endpoint);
  const parsed = parseBaseUrl(baseUrl);
  if ("problem" in parsed) throw new ModelSecretsError(parsed.problem, 400);
  if (!isModelEndpointApi(api)) throw new ModelSecretsError("Choose which API the service speaks.", 400);
  return { baseUrl: parsed.baseUrl, api };
}

/** The label the user gave, or null for none. */
function parseLabel(label: unknown): string | null {
  if (label === undefined || label === null) return null;
  if (typeof label !== "string") throw new ModelSecretsError("The name must be text.", 400);
  const trimmed = label.trim();
  if (trimmed.length > MODEL_SECRET_LABEL_LIMIT) {
    throw new ModelSecretsError(`The name can have at most ${MODEL_SECRET_LABEL_LIMIT} characters.`, 400);
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ModelSecretsError("The name can't contain line breaks.", 400);
  }
  return trimmed || null;
}

/**
 * What kind of secret it is, or the host of an endpoint, numbered when `taken`
 * has it already: "API key", "API key 2", "openrouter.ai".
 */
function defaultLabel(name: ModelSecretName, endpoint: ModelEndpoint | null, taken: ReadonlySet<string>): string {
  // Room for a number.
  const host = endpoint && new URL(endpoint.baseUrl).host.slice(0, MODEL_SECRET_LABEL_LIMIT - 3);
  const kind = host || MODEL_PROVIDERS.flatMap((provider) => [...provider.secrets]).find((secret) => secret.name === name)!.label;
  for (let n = 1; ; n++) {
    const label = n === 1 ? kind : `${kind} ${n}`;
    if (!taken.has(label)) return label;
  }
}

const providerOrder = (name: string) =>
  MODEL_PROVIDERS.findIndex((provider) => provider.id === providerOfSecret(name as ModelSecretName));

/** The user's rows, by provider in catalog order, then in the order they were added. */
async function rowsOf(tx: Tx | ReturnType<typeof db>, userId: string): Promise<AccountModelSecretRow[]> {
  const rows = await tx
    .select()
    .from(accountModelSecrets)
    .where(eq(accountModelSecrets.userId, userId))
    .orderBy(accountModelSecrets.createdAt, accountModelSecrets.id);
  return rows
    .filter((row) => isModelSecretName(row.name))
    .sort((a, b) => providerOrder(a.name) - providerOrder(b.name));
}

/** The row's value, or null when the current key can't decrypt it. */
function valueOf(row: AccountModelSecretRow): string | null {
  try {
    return decryptSecret(row.valueCiphertext, secretContext(row));
  } catch {
    return null;
  }
}

function sealed(row: Pick<AccountModelSecretRow, "id" | "userId" | "name">, value: string) {
  try {
    return {
      valueCiphertext: encryptSecret(value, secretContext(row)),
      valueHint: tokenHint(value, isMultilineSecret(row.name)),
    };
  } catch (err) {
    if (err instanceof SecretError) throw new ModelSecretsError(err.message, err.status);
    throw err;
  }
}

/** Where an endpoint's secret is for, and the provider of its models in the catalog. */
type SecretEndpoint = ModelEndpoint & { provider: string };

/**
 * Where the row's secret is for, when it is an endpoint's. A known service's
 * address isn't in the row, so it can change with the app.
 */
function endpointOf({ name, baseUrl, api }: Pick<AccountModelSecretRow, "name" | "baseUrl" | "api">): SecretEndpoint | null {
  if (!isModelSecretName(name)) return null;
  const service = serviceOfSecret(name);
  if (service) return { provider: providerOfSecret(name), baseUrl: service.baseUrl, api: service.api };
  return baseUrl && api ? { provider: baseUrl, baseUrl, api } : null;
}

function toSecret(row: AccountModelSecretRow): ModelSecret {
  const endpoint = endpointOf(row);
  return {
    id: row.id,
    name: row.name as ModelSecretName,
    label: row.label,
    hint: row.valueHint,
    readable: valueOf(row) !== null,
    updatedAt: row.updatedAt.toISOString(),
    ...(endpoint && {
      endpoint: {
        baseUrl: endpoint.baseUrl,
        api: endpoint.api,
        models: row.endpointCatalog?.models.length ?? null,
        error: row.endpointCatalog?.error ?? null,
      },
    }),
  };
}

/** Refuse a value the user already has: twice the same plan isn't twice the usage. A key may be for two endpoints. */
function assertNew(rows: AccountModelSecretRow[], name: ModelSecretName, value: string, baseUrl: string | null) {
  const same = rows.find((row) => row.name === name && row.baseUrl === baseUrl && valueOf(row) === value);
  if (same) throw new ModelSecretsError(`You already added this one, as "${same.label}".`, 409);
}

/** The user's secrets, in `ModelSecretList` order, without their values. */
export async function listUserModelSecrets(userId: string): Promise<ModelSecret[]> {
  return (await rowsOf(db(), userId)).map(toSecret);
}

/** Add a secret next to the ones the user has. Returns it without its value. */
export async function addUserModelSecret(userId: string, body: unknown): Promise<ModelSecret> {
  const input = bodyOf(body);
  const { name } = input;
  if (!isModelSecretName(name)) throw new ModelSecretsError("Unknown model secret", 400);
  const value = parseSecretValue(input.value, name);
  const label = parseLabel(input.label);
  const endpoint = parseEndpoint(input.endpoint, name);
  if (isEndpointSecret(name) && !endpoint) throw new ModelSecretsError("Enter the service's base URL.", 400);
  return db().transaction(async (tx) => {
    const siblings = (await rowsOf(tx, userId)).filter(
      (row) => providerOfSecret(row.name as ModelSecretName) === providerOfSecret(name)
    );
    if (siblings.length >= MAX_SECRETS_PER_PROVIDER) {
      throw new ModelSecretsError(`You can have at most ${MAX_SECRETS_PER_PROVIDER} secrets per provider.`, 400);
    }
    assertNew(siblings, name, value, endpoint?.baseUrl ?? null);
    const key = { id: randomUUID(), userId, name };
    const [row] = await tx
      .insert(accountModelSecrets)
      .values({
        ...key,
        ...sealed(key, value),
        ...endpoint,
        label: label ?? defaultLabel(name, endpoint, new Set(siblings.map((sibling) => sibling.label))),
      })
      .returning();
    return toSecret(row);
  });
}

/** Change a secret's value, its label or its endpoint. Null when the user has no such secret. */
export async function updateUserModelSecret(userId: string, id: string, body: unknown): Promise<ModelSecret | null> {
  const input = bodyOf(body);
  return db().transaction(async (tx) => {
    const rows = await rowsOf(tx, userId);
    const row = rows.find((candidate) => candidate.id === id);
    if (!row) return null;
    const name = row.name as ModelSecretName;
    const label = parseLabel(input.label);
    const value = input.value === undefined ? null : parseSecretValue(input.value, name);
    const endpoint = parseEndpoint(input.endpoint, name);
    const moved = endpoint !== null && endpoint.baseUrl !== row.baseUrl;
    // The value can't be read back from settings; sending it to another
    // address would be a way around that.
    if (moved && value === null && valueOf(row) !== "") {
      throw new ModelSecretsError("Enter the key again: it is only sent to the base URL it was entered for.", 400);
    }
    if (value !== null || moved) {
      const others = rows.filter((other) => other.id !== id);
      assertNew(others, name, value ?? "", endpoint?.baseUrl ?? row.baseUrl);
    }
    if (value === null && label === null && endpoint === null) return toSecret(row);
    const [updated] = await tx
      .update(accountModelSecrets)
      .set({
        ...(label !== null && { label }),
        ...endpoint,
        ...(value !== null && sealed(row, value)),
        ...((value !== null || endpoint !== null) && { updatedAt: new Date() }),
        // Another service, or another account at it: its models are read anew.
        ...((value !== null || moved) && { endpointCatalog: null }),
      })
      .where(eq(accountModelSecrets.id, id))
      .returning();
    return toSecret(updated);
  });
}

/** Remove one of the user's secrets. False when they have no such secret. */
export async function deleteUserModelSecret(userId: string, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const deleted = await db()
    .delete(accountModelSecrets)
    .where(and(eq(accountModelSecrets.userId, userId), eq(accountModelSecrets.id, id)))
    .returning({ id: accountModelSecrets.id });
  return deleted.length > 0;
}

/**
 * Put back a secret a run refreshed: the one with `id`, or without one (an
 * older runner) the one the run was given (`givenId`), else the user's first
 * of that name. False when it is gone.
 */
export async function saveRefreshedModelSecret(
  userId: string,
  name: ModelSecretName,
  body: unknown,
  givenId: string | null
): Promise<boolean> {
  const { id, value: given } = bodyOf(body);
  const value = parseSecretValue(given, name);
  return db().transaction(async (tx) => {
    const rows = (await rowsOf(tx, userId)).filter((row) => row.name === name);
    const row =
      id === undefined
        ? (rows.find((candidate) => candidate.id === givenId) ?? rows[0])
        : rows.find((candidate) => candidate.id === id);
    if (!row) return false;
    await tx
      .update(accountModelSecrets)
      .set({ ...sealed(row, value), updatedAt: new Date() })
      .where(eq(accountModelSecrets.id, row.id));
    return true;
  });
}

/** How the user's runs choose between a provider's secrets. */
export async function loadModelSecretStrategy(tx: Tx | ReturnType<typeof db>, userId: string): Promise<ModelSecretStrategy> {
  const [user] = await tx.select({ strategy: users.modelSecretStrategy }).from(users).where(eq(users.id, userId));
  return user?.strategy ?? "round-robin";
}

export async function setModelSecretStrategy(userId: string, body: unknown): Promise<ModelSecretStrategy> {
  const { strategy } = bodyOf(body);
  if (!isModelSecretStrategy(strategy)) throw new ModelSecretsError("Unknown strategy", 400);
  await db().update(users).set({ modelSecretStrategy: strategy }).where(eq(users.id, userId));
  return strategy;
}

/**
 * Keep what a run or a model check read from the user's endpoints. A failed
 * read keeps the models of the last good one: the service may be down for a
 * minute. Not kept when the secret was removed, or is for another URL by now,
 * or when a newer runner read the models: a run that began before an update
 * reports as it did until it ends.
 */
export async function saveEndpointReports(userId: string | null, reports: readonly EndpointReport[]): Promise<void> {
  if (!userId || !reports.length) return;
  await db().transaction(async (tx) => {
    const rows = await rowsOf(tx, userId);
    for (const report of reports) {
      const row = rows.find((candidate) => candidate.id === report.id && endpointOf(candidate)?.baseUrl === report.baseUrl);
      if (!row) continue;
      const kept = row.endpointCatalog;
      if (kept?.models.length && readerOf(kept) > readerOf(report)) continue;
      // A key for the plan alone is listed the plan's models by the service, whatever is known here.
      const covered = "planOnly" in report && report.planOnly ? undefined : serviceOfSecret(row.name as ModelSecretName)?.models;
      const catalog: EndpointCatalog =
        "error" in report
          ? { ...kept, models: kept?.models ?? [], error: report.error }
          : {
              models: covered ? report.models.filter(({ id }) => covered.includes(id)) : report.models,
              ...(report.reader !== undefined && { reader: report.reader }),
            };
      // Every run reports every minute, nearly always the same.
      if (JSON.stringify(catalog) === JSON.stringify(kept)) continue;
      await tx.update(accountModelSecrets).set({ endpointCatalog: catalog }).where(eq(accountModelSecrets.id, row.id));
    }
  });
}

/** The `ENDPOINT_READER` behind a report or a kept list. */
const readerOf = ({ reader }: { reader?: number }): number => reader ?? 1;

const OLDER_WORKER =
  "The worker that looked runs an older version of ApexBuild, which can't read these models. They are read again once a worker has this server's version.";

/**
 * A model check ended without a word about the user's endpoints: its runner is
 * older than they are. Said where no models were ever read, which would
 * otherwise look as if they were still being read. Only of secrets older than
 * `since`, when the check was claimed: it may not have been given a newer one.
 */
export async function saveEndpointsNotRead(userId: string | null, since: Date | null): Promise<void> {
  if (!userId || !since) return;
  await db().transaction(async (tx) => {
    for (const row of await rowsOf(tx, userId)) {
      if (row.endpointCatalog || !endpointOf(row) || row.updatedAt > since) continue;
      const endpointCatalog: EndpointCatalog = { models: [], error: OLDER_WORKER };
      await tx.update(accountModelSecrets).set({ endpointCatalog }).where(eq(accountModelSecrets.id, row.id));
    }
  });
}

/** Whether the models at one of the user's endpoints were never read, couldn't be the last time, or were by an older runner. */
export const hasUnreadEndpoint = async (tx: Tx, userId: string): Promise<boolean> =>
  (await rowsOf(tx, userId)).some(({ endpointCatalog: kept, ...row }) => {
    if (!endpointOf(row)) return false;
    return !kept || !!kept.error || readerOf(kept) < ENDPOINT_READER;
  });

/** The models of the user's endpoints, as last read, in the order the endpoints were added. */
export async function userEndpointCatalogs(
  userId: string,
  tx: Tx | ReturnType<typeof db> = db()
): Promise<(SecretEndpoint & EndpointCatalog)[]> {
  const rows = await tx
    .select({
      name: accountModelSecrets.name,
      baseUrl: accountModelSecrets.baseUrl,
      api: accountModelSecrets.api,
      catalog: accountModelSecrets.endpointCatalog,
    })
    .from(accountModelSecrets)
    .where(and(eq(accountModelSecrets.userId, userId), isNotNull(accountModelSecrets.endpointCatalog)))
    .orderBy(accountModelSecrets.createdAt, accountModelSecrets.id);
  return rows.flatMap(({ catalog, ...row }) => {
    const endpoint = endpointOf(row);
    return endpoint && catalog ? [{ ...endpoint, ...catalog }] : [];
  });
}

/** A user's secret, decrypted. */
export type UserModelSecret = Omit<ModelSecretChoice, "endpoint"> & {
  lastUsedAt: Date | null;
  /** For an endpoint's secret: where it is, and its models as last read. */
  endpoint: (SecretEndpoint & EndpointCatalog) | null;
};

/**
 * The decrypted secrets of a user, in `ModelSecretList` order. `null` (a
 * session whose account was deleted) has none: the run uses the worker's own
 * credentials. A value that can't be decrypted (the key changed) is left out
 * and logged; settings show it as unreadable.
 */
export async function loadUserModelSecrets(tx: Tx, userId: string | null): Promise<UserModelSecret[]> {
  if (!userId) return [];
  return (await rowsOf(tx, userId)).flatMap((row) => {
    const value = valueOf(row);
    if (value === null) {
      console.warn(`Model secret ${row.id} (${row.name}) of user ${userId} can't be decrypted; skipped.`);
      return [];
    }
    const endpoint = endpointOf(row);
    return [
      {
        id: row.id,
        name: row.name as ModelSecretName,
        label: row.label,
        value,
        lastUsedAt: row.lastUsedAt,
        endpoint: endpoint && { ...endpoint, ...(row.endpointCatalog ?? { models: [] }) },
      },
    ];
  });
}

/** The first of `secrets` for each variable. An endpoint's key alone says nothing, so it isn't one. */
export function modelSecretValues(secrets: readonly Pick<ModelSecretChoice, "name" | "value">[]): ModelSecretValues {
  const values: ModelSecretValues = {};
  for (const { name, value } of secrets) if (!isEndpointSecret(name) && !serviceOfSecret(name)) values[name] ??= value;
  return values;
}

/** The endpoints among `secrets`, for the runner to read their models. */
export const assignedEndpoints = (secrets: readonly UserModelSecret[]): AssignedEndpoint[] =>
  secrets.flatMap(({ id, value, endpoint }) => (endpoint ? [{ id, baseUrl: endpoint.baseUrl, apiKey: value }] : []));
