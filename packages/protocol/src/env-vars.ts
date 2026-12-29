// Per-workspace environment variables (Workspace → Environment variables):
// name/value pairs a workspace admin sets,
// stored encrypted and injected into every agent run's sandbox environment.
// Values are write-only: settings and the API return names (and whether a
// saved value can still be decrypted), never the values themselves.

import { MODEL_CREDENTIAL_ENV } from "./model-secrets.ts";

/** A variable name: letters, digits and underscores, starting with a letter or underscore. */
export const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const ENV_VAR_LIMITS = {
  nameMax: 128,
  /** Longest value accepted, in characters. */
  valueMax: 10_000,
  /** Most variables one workspace may store. */
  maxVariables: 200,
} as const;

/**
 * Names the platform or the sandbox needs for itself. A workspace variable
 * with one of these names would break the runner or the shell instead of
 * reaching the agent's scripts.
 */
const RESERVED_NAMES = new Set(
  [
    "PATH",
    "HOME",
    "SHELL",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "PWD",
    "OLDPWD",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "LC_CTYPE",
    "LC_MESSAGES",
    "TZ",
    "TERM",
    "HOSTNAME",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_EXTRA_CA_CERTS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "BASH_ENV",
    "ENV",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PERL5OPT",
    "PERL5LIB",
    "RUBYOPT",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
  ].map((name) => name.toUpperCase())
);

/** Model provider credentials are personal and belong in Settings → Model secrets. */
const MODEL_CREDENTIAL_NAMES = new Set(MODEL_CREDENTIAL_ENV.map((name) => name.toUpperCase()));

export function isEnvironmentVariableName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= ENV_VAR_LIMITS.nameMax && ENV_VAR_NAME.test(value);
}

/**
 * Why `name` can't be a workspace environment variable, or null when it can.
 * Used by settings, the API and the MCP tools before saving.
 */
export function envVarNameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name for the environment variable.";
  if (trimmed.length > ENV_VAR_LIMITS.nameMax) {
    return `The name can be at most ${ENV_VAR_LIMITS.nameMax} characters.`;
  }
  if (!ENV_VAR_NAME.test(trimmed)) {
    return "The name must be letters, digits and underscores, starting with a letter or underscore (e.g. ELEVENLABS_API_KEY).";
  }
  const upper = trimmed.toUpperCase();
  if (upper.startsWith("APEX_")) {
    return "Names starting with APEX_ are set by ApexBuild itself.";
  }
  if (RESERVED_NAMES.has(upper)) {
    return `${trimmed} is set by the system or the sandbox and can't be changed here.`;
  }
  if (MODEL_CREDENTIAL_NAMES.has(upper)) {
    return `${trimmed} is a model provider credential: set it in Settings → Model secrets instead.`;
  }
  return null;
}

/**
 * Why `value` can't be saved for a workspace environment variable, or null
 * when it can. Values are trimmed; an environment variable value is one line.
 */
export function envVarValueProblem(value: unknown): string | null {
  if (typeof value !== "string") return "Enter a value.";
  const trimmed = value.trim();
  if (!trimmed) return "Enter a value.";
  if (trimmed.length > ENV_VAR_LIMITS.valueMax) {
    return `The value is longer than ${ENV_VAR_LIMITS.valueMax} characters.`;
  }
  if (/[\r\n]/.test(trimmed)) return "The value can't contain line breaks.";
  if (trimmed.includes("\0")) return "The value can't contain a NUL character.";
  return null;
}

/** A saved variable as Settings lists it: its name and metadata, never its value. */
export type EnvironmentVariable = {
  name: string;
  /** ISO 8601 */
  updatedAt: string;
  /** False when the saved value can't be decrypted with the current secrets key. */
  readable: boolean;
};

/** Response of `GET /api/workspaces/:workspace/environment-variables`. */
export type EnvironmentVariablesInfo = {
  variables: EnvironmentVariable[];
  /** Values are encrypted with the built-in development key. */
  developmentKey: boolean;
  /** Most variables this workspace may have. */
  maxVariables: number;
};

/** Body of `PUT /api/workspaces/:workspace/environment-variables/:name`. */
export type SetEnvironmentVariableRequest = { value: string };

/** Response of setting one variable. Never carries the value. */
export type EnvironmentVariableResponse = { variable: EnvironmentVariable };

/** The decrypted values a run gets, by variable name. */
export type EnvironmentVariableValues = Record<string, string>;
