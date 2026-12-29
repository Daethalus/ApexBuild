// Model provider credentials of a user (Settings → Model secrets), any number
// per provider. Every run of a session the user owns can use them:
// their chats, the task sessions they start, their subagents, the workflows
// they execute and their director. Which one a run gets is decided when its
// runner fetches it (`model-secret-choice.ts`). Values are encrypted before
// they reach the database and are never returned to a browser.
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import {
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
  if (typeof value !== "string") throw new ModelSecretsError("Enter the value.", 400);
  const trimmed = value.trim();
  if (!trimmed) throw new ModelSecretsError("Enter the value.", 400);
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

/** What kind of secret it is, numbered when `taken` has it already: "API key", "API key 2". */
function defaultLabel(name: ModelSecretName, taken: ReadonlySet<string>): string {
  const kind = MODEL_PROVIDERS.flatMap((provider) => [...provider.secrets]).find((secret) => secret.name === name)!.label;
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

const toSecret = (row: AccountModelSecretRow): ModelSecret => ({
  id: row.id,
  name: row.name as ModelSecretName,
  label: row.label,
  hint: row.valueHint,
  readable: valueOf(row) !== null,
  updatedAt: row.updatedAt.toISOString(),
});

/** Refuse a value the user already has: twice the same plan isn't twice the usage. */
function assertNew(rows: AccountModelSecretRow[], name: ModelSecretName, value: string) {
  const same = rows.find((row) => row.name === name && valueOf(row) === value);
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
  return db().transaction(async (tx) => {
    const siblings = (await rowsOf(tx, userId)).filter(
      (row) => providerOfSecret(row.name as ModelSecretName) === providerOfSecret(name)
    );
    if (siblings.length >= MAX_SECRETS_PER_PROVIDER) {
      throw new ModelSecretsError(`You can have at most ${MAX_SECRETS_PER_PROVIDER} secrets per provider.`, 400);
    }
    assertNew(siblings, name, value);
    const key = { id: randomUUID(), userId, name };
    const [row] = await tx
      .insert(accountModelSecrets)
      .values({
        ...key,
        ...sealed(key, value),
        label: label ?? defaultLabel(name, new Set(siblings.map((sibling) => sibling.label))),
      })
      .returning();
    return toSecret(row);
  });
}

/** Change a secret's value, its label or both. Null when the user has no such secret. */
export async function updateUserModelSecret(userId: string, id: string, body: unknown): Promise<ModelSecret | null> {
  const input = bodyOf(body);
  return db().transaction(async (tx) => {
    const rows = await rowsOf(tx, userId);
    const row = rows.find((candidate) => candidate.id === id);
    if (!row) return null;
    const name = row.name as ModelSecretName;
    const label = parseLabel(input.label);
    const value = input.value === undefined ? null : parseSecretValue(input.value, name);
    if (value !== null) assertNew(rows.filter((other) => other.id !== id), name, value);
    if (value === null && label === null) return toSecret(row);
    const [updated] = await tx
      .update(accountModelSecrets)
      .set({ ...(label !== null && { label }), ...(value !== null && { ...sealed(row, value), updatedAt: new Date() }) })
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

/** A user's secret, decrypted. */
export type UserModelSecret = ModelSecretChoice & { lastUsedAt: Date | null };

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
    return [{ id: row.id, name: row.name as ModelSecretName, label: row.label, value, lastUsedAt: row.lastUsedAt }];
  });
}

/** The first of `secrets` for each variable. */
export function modelSecretValues(secrets: readonly ModelSecretChoice[]): ModelSecretValues {
  const values: ModelSecretValues = {};
  for (const { name, value } of secrets) values[name] ??= value;
  return values;
}
