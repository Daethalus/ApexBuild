// Encryption for secrets stored in the database: git access tokens, model
// provider credentials, connector sign-ins, environment variables.
// AES-256-GCM with a random IV per value and the row's context as additional
// authenticated data, so a ciphertext copied to another row doesn't decrypt.
//
// The key is `secrets.key` in the data directory, generated on the first
// start, or `APEX_SECRETS_KEY`. Losing it makes every stored secret unreadable.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { dataDirectory } from "./config.ts";

const VERSION = "v1";

export class SecretError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "SecretError";
    this.status = status;
  }
}

function decodeKey(text: string, source: string): Buffer {
  const decoded = Buffer.from(text.trim(), "base64");
  if (decoded.length !== 32) throw new SecretError(`${source} must be 32 bytes in base64.`, 503);
  return decoded;
}

let cached: { file: string; key: Buffer } | null = null;

/** The key in `file`, generated when there is none. */
function fileKey(file: string): Buffer {
  if (cached?.file === file) return cached.key;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    mkdirSync(path.dirname(file), { recursive: true });
    // Written in full under another name, then linked: a crash can't leave
    // half a key, and an existing one is never replaced.
    const draft = `${file}.${process.pid}`;
    writeFileSync(draft, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
    chmodSync(draft, 0o600);
    try {
      linkSync(draft, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(draft, { force: true });
    }
    text = readFileSync(file, "utf8");
  }
  const key = decodeKey(text, file);
  cached = { file, key };
  return key;
}

/** The 32-byte key, or a `SecretError` with a message for the operator. */
function key(): Buffer {
  const configured = process.env.APEX_SECRETS_KEY?.trim();
  if (configured) return decodeKey(configured, "APEX_SECRETS_KEY");
  return fileKey(path.join(dataDirectory(), "secrets.key"));
}

/** Load the key, generating it on the first start; throws when it is unusable. */
export function ensureSecretsKey(): void {
  key();
}

/**
 * Encrypt a secret for storage. `context` binds it to its row, e.g.
 * `git_credentials:<id>`. Stored as `v1:<iv>:<tag>:<ciphertext>`, each part
 * base64url.
 */
export function encryptSecret(plaintext: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [
    VERSION,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

/**
 * Decrypt a stored secret. Throws `SecretError` when the key is missing or
 * wrong, or the value was tampered with or moved to another row.
 */
export function decryptSecret(stored: string, context: string): string {
  const [version, iv, tag, ciphertext] = stored.split(":");
  if (version !== VERSION || !iv || !tag || ciphertext === undefined) {
    throw new SecretError("Can't read this token with the current key. Replace the token.", 422);
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch (err) {
    if (err instanceof SecretError) throw err;
    throw new SecretError("Can't read this token with the current key. Replace the token.", 422);
  }
}

/** The last four characters of a token, for settings. */
export function tokenHint(token: string, file = false): string {
  // A multi-line secret is a small file, not a key: its last characters mean nothing.
  return file ? "file" : token.slice(-4);
}

/**
 * Replace every occurrence of a secret value in `text` with `***`, longest
 * values first. Used for run logs and error messages, which may carry output
 * of a command that printed its environment. Returns the text unchanged when
 * there are no secrets or the text is undefined.
 */
export function redactSecrets(text: string | undefined, secrets: Record<string, string>): string | undefined {
  if (text === undefined) return undefined;
  const values = [...new Set(Object.values(secrets).filter((value) => value.length > 0))].sort(
    (a, b) => b.length - a.length
  );
  let out = text;
  for (const value of values) out = out.split(value).join("***");
  return out;
}

/**
 * Replace secret values inside every string of a JSON-like value (objects and
 * arrays), leaving other values alone. Used for tool inputs and results, run
 * issue details and other structured output that can carry a secret.
 */
export function redactSecretsIn<T>(value: T, secrets: Record<string, string>): T {
  if (typeof value === "string") return redactSecrets(value, secrets) as T;
  if (Array.isArray(value)) return value.map((item) => redactSecretsIn(item, secrets)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactSecretsIn(item, secrets);
    }
    return out as T;
  }
  return value;
}
