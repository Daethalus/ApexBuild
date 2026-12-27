// Model provider credentials of a user (Settings → Model secrets).
// Every run of a session the user owns gets them:
// their chats, the task sessions they start, their subagents, the workflows
// they execute and their director. Values are encrypted before they reach the
// database and are never returned to a browser; runners get them in their
// assignment (`loadUserModelSecrets`).
import { and, eq } from "drizzle-orm";

import {
  isModelSecretName,
  MODEL_PROVIDERS,
  MODEL_SECRET_NAMES,
  MODEL_SECRET_VALUE_LIMIT,
  type ModelSecret,
  type ModelSecretName,
  type ModelSecretValues,
} from "@apex/protocol/model-secrets";

import { db, type Tx } from "./db/index.ts";
import { accountModelSecrets, type AccountModelSecretRow } from "./db/schema.ts";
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

/** Binds a user's secret to its user and variable, so it can't be moved to another. */
const accountContext = (userId: string, name: string) => `account_model_secrets:${userId}:${name}`;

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

/** The value to store, or a 400 with a message for the user. */
export function parseSecretValue(body: unknown, name?: ModelSecretName): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ModelSecretsError("Invalid JSON body", 400);
  }
  const { value } = body as { value?: unknown };
  if (typeof value !== "string") throw new ModelSecretsError("Enter the value.", 400);
  const trimmed = value.trim();
  if (!trimmed) throw new ModelSecretsError("Enter the value.", 400);
  if (trimmed.length > MODEL_SECRET_VALUE_LIMIT) {
    throw new ModelSecretsError("The value is too long.", 400);
  }
  if (name && isMultilineSecret(name)) {
    if (INVALID_MULTILINE.test(trimmed)) {
      throw new ModelSecretsError("The value contains unsupported control characters.", 400);
    }
  } else if (INVALID_CHARACTERS.test(trimmed)) {
    throw new ModelSecretsError("The value can't contain spaces or line breaks.", 400);
  }
  if (name === "CODEX_AUTH_JSON") assertCodexAuthJson(trimmed);
  return trimmed;
}

function secretName(name: string): ModelSecretName {
  if (!isModelSecretName(name)) throw new ModelSecretsError("Unknown model secret", 404);
  return name;
}

const order = (name: string) => MODEL_SECRET_NAMES.indexOf(name as ModelSecretName);

const toSecret = (row: AccountModelSecretRow): ModelSecret => ({
  name: row.name as ModelSecretName,
  hint: row.valueHint,
  readable: (() => {
    try {
      decryptSecret(row.valueCiphertext, accountContext(row.userId, row.name));
      return true;
    } catch {
      return false;
    }
  })(),
  updatedAt: row.updatedAt.toISOString(),
});

/** The user's secrets, in catalog order, without their values. */
export async function listUserModelSecrets(userId: string): Promise<ModelSecret[]> {
  const rows = await db()
    .select()
    .from(accountModelSecrets)
    .where(eq(accountModelSecrets.userId, userId));
  return rows
    .filter((row) => isModelSecretName(row.name))
    .sort((a, b) => order(a.name) - order(b.name))
    .map(toSecret);
}

/** Add or replace one of the user's secrets. Returns it without its value. */
export async function setUserModelSecret(
  userId: string,
  name: string,
  body: unknown
): Promise<ModelSecret> {
  const variable = secretName(name);
  const value = parseSecretValue(body, variable);
  let ciphertext: string;
  try {
    ciphertext = encryptSecret(value, accountContext(userId, variable));
  } catch (err) {
    if (err instanceof SecretError) throw new ModelSecretsError(err.message, err.status);
    throw err;
  }
  const hint = tokenHint(value, isMultilineSecret(variable));
  const [row] = await db()
    .insert(accountModelSecrets)
    .values({ userId, name: variable, valueCiphertext: ciphertext, valueHint: hint })
    .onConflictDoUpdate({
      target: [accountModelSecrets.userId, accountModelSecrets.name],
      set: { valueCiphertext: ciphertext, valueHint: hint, updatedAt: new Date() },
    })
    .returning();
  return toSecret(row);
}

/** Remove one of the user's secrets. False when it wasn't set. */
export async function deleteUserModelSecret(userId: string, name: string): Promise<boolean> {
  const variable = secretName(name);
  const deleted = await db()
    .delete(accountModelSecrets)
    .where(and(eq(accountModelSecrets.userId, userId), eq(accountModelSecrets.name, variable)))
    .returning({ name: accountModelSecrets.name });
  return deleted.length > 0;
}

/**
 * The decrypted secrets of a user, for a runner's assignment. `null` (a
 * session whose account was deleted) has none: the run uses the worker's own
 * credentials. A value that can't be decrypted (the key changed) is left out
 * and logged; settings show it as unreadable.
 */
export async function loadUserModelSecrets(tx: Tx, userId: string | null): Promise<ModelSecretValues> {
  const values: ModelSecretValues = {};
  if (!userId) return values;
  const rows = await tx
    .select()
    .from(accountModelSecrets)
    .where(eq(accountModelSecrets.userId, userId));
  for (const row of rows) {
    if (!isModelSecretName(row.name)) continue;
    try {
      values[row.name] = decryptSecret(row.valueCiphertext, accountContext(userId, row.name));
    } catch {
      console.warn(`Model secret ${row.name} of user ${userId} can't be decrypted; skipped.`);
    }
  }
  return values;
}
