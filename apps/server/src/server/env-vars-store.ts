// Workspace environment variables (Settings → Environment variables,
// docs/environment-variables.md): name/value pairs a workspace admin sets,
// encrypted at rest with the same encryption as connector credentials and
// model secrets, and injected into every agent run's sandbox environment.
// Values are write-only: the API and settings UI only ever get names.
import { and, asc, eq } from "drizzle-orm";

import {
  ENV_VAR_LIMITS,
  envVarNameProblem,
  envVarValueProblem,
  type EnvironmentVariable,
  type EnvironmentVariablesInfo,
} from "@apex/protocol/env-vars";

import { db, type Db, type Tx } from "./db/index.ts";
import {
  type RunRow,
  type WorkspaceEnvironmentVariableRow,
  workspaceEnvironmentVariables,
} from "./db/schema.ts";
import { decryptSecret, encryptSecret, SecretError, usingDevelopmentKey } from "./secrets.ts";

export class EnvVarError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "EnvVarError";
  }
}

/** Bind a saved value to its workspace and variable, so it can't be moved to another row. */
export const envVarContext = (workspaceId: string, name: string) =>
  `workspace_environment_variables:${workspaceId}:${name}`;

/** Bind a run's snapshot to the run, separate from the workspace's editable rows. */
const runEnvContext = (runId: string) => `runs:${runId}:environment_variables`;

function toVariable(row: Pick<WorkspaceEnvironmentVariableRow, "workspaceId" | "name" | "valueCiphertext" | "updatedAt">): EnvironmentVariable {
  let readable = true;
  try {
    decryptSecret(row.valueCiphertext, envVarContext(row.workspaceId, row.name));
  } catch {
    readable = false;
  }
  return { name: row.name, updatedAt: row.updatedAt.toISOString(), readable };
}

/** The body's value, trimmed, or a 400 with what is wrong. */
export function parseEnvVarValue(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new EnvVarError("Invalid JSON body", 400);
  }
  const value = (body as { value?: unknown }).value;
  const problem = envVarValueProblem(value);
  if (problem) throw new EnvVarError(problem, 400);
  return (value as string).trim();
}

function checkedName(name: string): string {
  const trimmed = name.trim();
  const problem = envVarNameProblem(trimmed);
  if (problem) throw new EnvVarError(problem, 400);
  return trimmed;
}

/** The workspace's saved variables, by name, without values. */
export async function listWorkspaceEnvVars(
  workspaceId: string,
  conn: Db | Tx = db()
): Promise<EnvironmentVariable[]> {
  const rows = await conn
    .select()
    .from(workspaceEnvironmentVariables)
    .where(eq(workspaceEnvironmentVariables.workspaceId, workspaceId))
    .orderBy(asc(workspaceEnvironmentVariables.name));
  return rows.map(toVariable);
}

/** What Settings → Environment variables lists: names, metadata, no values. */
export async function environmentVariablesInfo(workspaceId: string): Promise<EnvironmentVariablesInfo> {
  return {
    variables: await listWorkspaceEnvVars(workspaceId),
    developmentKey: usingDevelopmentKey(),
    maxVariables: ENV_VAR_LIMITS.maxVariables,
  };
}

/**
 * Add or replace one variable. Returns its name and metadata, never the
 * value. The value is encrypted with the workspace and variable as context.
 */
export async function setWorkspaceEnvVar(
  workspaceId: string,
  userId: string,
  name: string,
  body: unknown
): Promise<EnvironmentVariable> {
  const variable = checkedName(name);
  const value = parseEnvVarValue(body);
  let ciphertext: string;
  try {
    ciphertext = encryptSecret(value, envVarContext(workspaceId, variable));
  } catch (error) {
    if (error instanceof SecretError) throw new EnvVarError(error.message, error.status);
    throw error;
  }
  return db().transaction(async (tx) => {
    const existing = await tx
      .select({ name: workspaceEnvironmentVariables.name })
      .from(workspaceEnvironmentVariables)
      .where(eq(workspaceEnvironmentVariables.workspaceId, workspaceId));
    if (!existing.some((row) => row.name === variable) && existing.length >= ENV_VAR_LIMITS.maxVariables) {
      throw new EnvVarError(
        `This workspace already has ${ENV_VAR_LIMITS.maxVariables} environment variables; remove one first.`,
        409
      );
    }
    const [row] = await tx
      .insert(workspaceEnvironmentVariables)
      .values({
        workspaceId,
        name: variable,
        valueCiphertext: ciphertext,
        createdBy: userId,
        updatedBy: userId,
      })
      .onConflictDoUpdate({
        target: [workspaceEnvironmentVariables.workspaceId, workspaceEnvironmentVariables.name],
        set: { valueCiphertext: ciphertext, updatedBy: userId, updatedAt: new Date() },
      })
      .returning();
    return toVariable(row);
  });
}

/** Remove one variable. False when it wasn't set. */
export async function deleteWorkspaceEnvVar(workspaceId: string, name: string): Promise<boolean> {
  const variable = checkedName(name);
  const deleted = await db()
    .delete(workspaceEnvironmentVariables)
    .where(
      and(
        eq(workspaceEnvironmentVariables.workspaceId, workspaceId),
        eq(workspaceEnvironmentVariables.name, variable)
      )
    )
    .returning({ name: workspaceEnvironmentVariables.name });
  return deleted.length > 0;
}

/**
 * Decrypt every variable of a workspace for a run's assignment. A value that
 * can't be decrypted (the key changed) is left out and logged without its
 * value. Values only ever go into the assignment response, never a stored
 * assignment or a log.
 */
export async function loadWorkspaceEnvValues(
  conn: Db | Tx,
  workspaceId: string
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  const rows = await conn
    .select()
    .from(workspaceEnvironmentVariables)
    .where(eq(workspaceEnvironmentVariables.workspaceId, workspaceId));
  for (const row of rows) {
    try {
      values[row.name] = decryptSecret(row.valueCiphertext, envVarContext(workspaceId, row.name));
    } catch {
      console.warn(`Workspace environment variable ${row.name} of workspace ${workspaceId} can't be decrypted; skipped.`);
    }
  }
  return values;
}

/**
 * Seal a run's environment snapshot at queue time. The snapshot is encrypted
 * with the run's id, so a run keeps the values it was queued with (edits and
 * deletions apply to new runs only) without writing them in plain text to the
 * stored assignment.
 */
export function sealRunEnvValues(runId: string, values: Record<string, string>): string {
  // An empty snapshot is marked with an empty string, not NULL: a run queued
  // before any variable existed must not pick up one added before it starts.
  return Object.keys(values).length ? encryptSecret(JSON.stringify(values), runEnvContext(runId)) : "";
}

/** Recently opened snapshots, by run id: a run's snapshot never changes, and every event batch masks with it. */
const snapshotCache = new Map<string, { ciphertext: string; values: Record<string, string> }>();
const MAX_CACHED_SNAPSHOTS = 256;

/** Open a run's sealed environment snapshot. An unreadable snapshot means no variables. */
export function openRunEnvValues(runId: string, ciphertext: string | null): Record<string, string> {
  // Empty string is the snapshot of a run queued when the workspace had no
  // variables; null is a run from before the feature (fall back to current).
  if (ciphertext === "") return {};
  if (!ciphertext) return {};
  const cached = snapshotCache.get(runId);
  if (cached?.ciphertext === ciphertext) return cached.values;
  try {
    const parsed = JSON.parse(decryptSecret(ciphertext, runEnvContext(runId))) as unknown;
    const values: Record<string, string> = {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string") values[name] = value;
      }
    }
    if (snapshotCache.size >= MAX_CACHED_SNAPSHOTS) {
      const oldest = snapshotCache.keys().next().value;
      if (oldest !== undefined) snapshotCache.delete(oldest);
    }
    snapshotCache.set(runId, { ciphertext, values });
    return values;
  } catch {
    console.warn(`The environment variables snapshot of run ${runId} can't be decrypted; skipped.`);
    return {};
  }
}

/**
 * The environment variables a run gets or masks by: its snapshot when it was
 * queued with one, else the workspace's current variables (runs queued by an
 * older backend or inserted directly by tests). Directors never get a
 * workspace's variables.
 */
export async function loadRunEnvValues(
  conn: Db | Tx,
  run: Pick<RunRow, "id" | "assignment" | "environmentVariablesCiphertext">,
  workspaceId: string | null | undefined
): Promise<Record<string, string>> {
  if (run.assignment.role === "director") return {};
  if (run.environmentVariablesCiphertext !== null && run.environmentVariablesCiphertext !== undefined) {
    return openRunEnvValues(run.id, run.environmentVariablesCiphertext);
  }
  if (!workspaceId) return {};
  return loadWorkspaceEnvValues(conn, workspaceId);
}
