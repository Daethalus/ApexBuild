// Model provider credentials of a user (Settings → Model secrets,
// docs/user-ownership.md). Every run of a session the user owns gets them:
// their chats, the task sessions they start, their subagents, the workflows
// they execute and their director. Values are encrypted before they reach the
// database and are never returned to a browser; runners get them in their
// assignment (`loadUserModelSecrets`).
//
// Workspaces had their own secrets before (`model_secrets`).
// `migrateWorkspaceModelSecrets` copies them, re-encrypted, to each
// workspace's owner at startup.
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";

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
import { accountModelSecrets, type AccountModelSecretRow, modelSecrets } from "./db/schema.ts";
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

/** What a workspace secret (from earlier releases) was encrypted with: its workspace and variable. */
const workspaceContext = (workspaceId: string, name: string) => `model_secrets:${workspaceId}:${name}`;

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

// ---------------------------------------------------------------------------
// From workspace secrets to the owner's
// ---------------------------------------------------------------------------

/**
 * The member a workspace's things move to: the admin who created it (their
 * membership was written in the same transaction as the workspace, so it has
 * the workspace's `created_at`), else the oldest admin, else the oldest
 * member. The same order as migration `0067_user_ownership`.
 *
 * Of `model_secrets.workspace_id`, spelled out: Drizzle leaves a column of a
 * single-table select unqualified, and inside this subquery a bare
 * "workspace_id" would be the member's.
 */
const modelSecretOwnerSql = sql<string | null>`(
  select m.user_id from workspace_members m
  join workspaces w on w.id = m.workspace_id
  join users u on u.id = m.user_id
  where m.workspace_id = "model_secrets"."workspace_id"
  order by (m.role = 'admin') desc, (m.created_at = w.created_at) desc,
    m.created_at asc, u.created_at asc, m.user_id asc
  limit 1
)`;

/**
 * Copy every workspace model secret that wasn't copied yet to the workspace
 * owner's secrets, re-encrypted for them, and stamp it `migrated_at`. An
 * owner's own secret of the same name wins, and among their workspaces the
 * most recently updated one does. Values that can't be decrypted (the key
 * changed) are left for a later start, when the key may be back. Runs at
 * startup (`instrumentation.ts`) under an advisory lock, so two instances
 * take turns; running it again only finds the rows it couldn't copy.
 */
export async function migrateWorkspaceModelSecrets(): Promise<{ copied: number; skipped: number }> {
  return db().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('apex.model_secrets.migration'))`);
    const rows = await tx
      .select({
        workspaceId: modelSecrets.workspaceId,
        name: modelSecrets.name,
        valueCiphertext: modelSecrets.valueCiphertext,
        valueHint: modelSecrets.valueHint,
        updatedAt: modelSecrets.updatedAt,
        owner: modelSecretOwnerSql,
      })
      .from(modelSecrets)
      .where(isNull(modelSecrets.migratedAt))
      .orderBy(desc(modelSecrets.updatedAt), asc(modelSecrets.workspaceId));
    let copied = 0;
    let skipped = 0;
    for (const row of rows) {
      const done = and(eq(modelSecrets.workspaceId, row.workspaceId), eq(modelSecrets.name, row.name));
      if (!row.owner || !isModelSecretName(row.name)) {
        // Nobody to give it to (a workspace without members), or a variable
        // the catalog dropped: nothing will ever read it.
        await tx.update(modelSecrets).set({ migratedAt: sql`now()` }).where(done);
        continue;
      }
      let value: string;
      let ciphertext: string;
      try {
        value = decryptSecret(row.valueCiphertext, workspaceContext(row.workspaceId, row.name));
        ciphertext = encryptSecret(value, accountContext(row.owner, row.name));
      } catch {
        console.warn(
          `Model secret ${row.name} of workspace ${row.workspaceId} can't be decrypted; it moves to the owner once the key can read it.`
        );
        skipped++;
        continue;
      }
      // The newest of the owner's workspaces goes first; an existing secret wins.
      const inserted = await tx
        .insert(accountModelSecrets)
        .values({ userId: row.owner, name: row.name, valueCiphertext: ciphertext, valueHint: row.valueHint })
        .onConflictDoNothing()
        .returning({ name: accountModelSecrets.name });
      if (inserted.length) copied++;
      await tx.update(modelSecrets).set({ migratedAt: sql`now()` }).where(done);
    }
    return { copied, skipped };
  });
}
