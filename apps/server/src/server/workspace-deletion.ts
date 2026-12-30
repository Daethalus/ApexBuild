// Deleting workspaces, for good and with everything in them: the one an admin
// deletes in Workspace → General, and those of an organization that goes with
// its only member (`users-store.ts`).
import { and, eq, inArray, ne, notInArray } from "drizzle-orm";

import { revokeWorkspaceGrants } from "./connectors.ts";
import { db, type Tx } from "./db/index.ts";
import { ACTIVE_RUN_STATUSES, agents, files, runs, runTranscripts, sessions, tasks, workspaces } from "./db/schema.ts";
import { deleteStoredFiles } from "./files/store.ts";
import { signal } from "./signals.ts";
import { transcriptStorageKeys } from "./transcripts.ts";

/**
 * Delete a workspace: its sessions, tasks, agents, workflows, knowledge,
 * repositories, connectors, credentials and inbox items, whoever they belong
 * to. Admins only (the route checks that). What agents pushed stays at the git
 * host. False when it is gone already.
 */
export async function deleteWorkspace(workspaceId: string): Promise<boolean> {
  const fileKeys = await db().transaction(async (tx) => {
    const [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return workspace ? deleteWorkspaceInTx(tx, workspaceId) : null;
  });
  if (!fileKeys) return false;
  await deleteStoredFiles(fileKeys);
  return true;
}

/**
 * The deletion itself, as part of `tx`. Workers are told to stop its runs, and
 * open event streams of its sessions end with `gone`. Returns the storage keys
 * to delete after the commit: storage doesn't cascade like rows do.
 */
export async function deleteWorkspaceInTx(tx: Tx, workspaceId: string): Promise<string[]> {
  // A director session belongs to its user and only has an anchor here
  // (`syncWorkspaceAccess`). It stays, and so do the transcripts it continues
  // from, also of one whose user lost the workspace before.
  await tx
    .update(sessions)
    .set({ workspaceId: null })
    .where(and(eq(sessions.workspaceId, workspaceId), eq(sessions.kind, "director")));
  const own = tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.workspaceId, workspaceId));
  await tx
    .update(runTranscripts)
    .set({ workspaceId: null })
    .where(and(eq(runTranscripts.workspaceId, workspaceId), notInArray(runTranscripts.sessionId, own)));

  const stored = await tx
    .select({ key: files.storageKey })
    .from(files)
    .where(eq(files.workspaceId, workspaceId));
  const transcripts = await transcriptStorageKeys(tx, { workspaceIds: [workspaceId] });

  const active = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(inArray(runs.sessionId, own), inArray(runs.status, ACTIVE_RUN_STATUSES)));
  for (const run of active) {
    await signal(tx, { topic: `run:${run.id}`, type: "cancel" });
    await signal(tx, { topic: `run:${run.id}`, type: "closed" });
  }
  for (const session of await own) {
    await signal(tx, { topic: `session:${session.id}`, type: "deleted" });
  }
  await revokeWorkspaceGrants(tx, workspaceId);

  // The workspace doesn't cascade to its agents and tasks, so those go first,
  // and before the tasks their sessions. The rest cascades.
  await tx.delete(sessions).where(eq(sessions.workspaceId, workspaceId));
  await tx.delete(tasks).where(eq(tasks.workspaceId, workspaceId));
  await tx.delete(agents).where(eq(agents.workspaceId, workspaceId));
  await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
  return [...stored.map((file) => file.key), ...transcripts];
}
