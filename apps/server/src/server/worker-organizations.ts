// Whose work a worker takes (docs/architecture.md §5.7). A worker given to an
// organization takes only what that organization's workspaces queue: runs and
// model checks. One without an organization is public and takes everybody's;
// the built-in worker always is.
//
// Every place that hands out work or explains why it waits asks these
// conditions, so they can't disagree.
// `organization` is the worker's: its value, or `externalWorkers.organizationId`
// in a query that left-joins that table to `workers` (the built-in worker has
// no row there: null, public).
import { eq, inArray, sql, type AnyColumn, type SQL } from "drizzle-orm";

import type { Tx } from "./db/index.ts";
import { externalWorkers, modelDiscoveries, runs, sessions, workspaceMembers, workspaces } from "./db/schema.ts";

export type WorkerOrganization = string | null | AnyColumn;

/** `inOrganization`, asked of a worker: true for a public one. */
function serves(
  organization: WorkerOrganization,
  inOrganization: (id: SQL) => SQL
): SQL | undefined {
  if (organization === null) return undefined;
  if (typeof organization === "string") return inOrganization(sql`${organization}`);
  return sql`(${organization} is null or ${inOrganization(sql`${organization}`)})`;
}

const workspaceIn = (workspaceId: AnyColumn | SQL, organization: SQL) =>
  sql`exists (
    select 1 from workspaces owned
    where owned.id = ${workspaceId} and owned.organization_id = ${organization}
  )`;

const userIn = (userId: AnyColumn | SQL, organization: SQL) =>
  sql`exists (
    select 1 from organization_members om
    where om.user_id = ${userId} and om.organization_id = ${organization}
  )`;

/** The user can open a workspace of another organization. */
const worksElsewhere = (userId: AnyColumn | SQL, organization: SQL) =>
  sql`exists (
    select 1 from workspace_members wm
    join workspaces elsewhere on elsewhere.id = wm.workspace_id
    where wm.user_id = ${userId} and elsewhere.organization_id <> ${organization}
  )`;

/** The worker takes work of the workspace `workspaceId`. */
export const servesWorkspace = (organization: WorkerOrganization, workspaceId: string | AnyColumn) =>
  serves(organization, (org) => workspaceIn(sql`${workspaceId}`, org));

/** The worker takes work of an account that belongs to no workspace: it is in an organization of theirs. */
export const servesUser = (organization: WorkerOrganization, userId: string) =>
  serves(organization, (org) => userIn(sql`${userId}`, org));

/** The worker takes the owner's work: the workspace's, or without one the account's. */
export const servesOwner = (
  organization: WorkerOrganization,
  owner: { userId: string; workspaceId: string | null }
) =>
  owner.workspaceId
    ? servesWorkspace(organization, owner.workspaceId)
    : servesUser(organization, owner.userId);

/** A run queued for an account's director. */
export const isDirectorRun = sql`${runs.assignment} ->> 'role' = 'director'`;

/**
 * The worker takes the run in `runs`, joined to `sessions`. A director works
 * for its user across all their workspaces, not for the one its session
 * happens to be anchored to. So an organization's worker runs it only when
 * all of them are that organization's: the run would hand it the others'.
 */
export const servesRun = (organization: WorkerOrganization) =>
  serves(
    organization,
    (org) => sql`case when ${isDirectorRun}
      then ${userIn(sessions.userId, org)} and not ${worksElsewhere(sessions.userId, org)}
      else ${workspaceIn(sessions.workspaceId, org)} end`
  );

/**
 * The worker takes the check in `model_discoveries`. One asked for in account
 * settings names no workspace: any of the user's organizations' workers may
 * run it.
 */
export const servesCheck = (organization: WorkerOrganization) =>
  serves(
    organization,
    (org) => sql`case when ${modelDiscoveries.workspaceId} is null
      then ${userIn(modelDiscoveries.userId, org)}
      else ${workspaceIn(modelDiscoveries.workspaceId, org)} end`
  );

/**
 * Only a public worker may run the user's director: they can open workspaces
 * of more than one organization (`servesRun`).
 */
export async function directorNeedsPublicWorker(tx: Tx, userId: string): Promise<boolean> {
  const rows = await tx
    .selectDistinct({ id: workspaces.organizationId })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaceMembers.userId, userId))
    .limit(2);
  return rows.length > 1;
}

/** One of the organizations' workers, by name, or null when they have none. They can't be deleted before it is given away: it would turn public. */
export async function workerOf(tx: Tx, organizationIds: string[]): Promise<string | null> {
  if (!organizationIds.length) return null;
  const [worker] = await tx
    .select({ id: externalWorkers.id })
    .from(externalWorkers)
    .where(inArray(externalWorkers.organizationId, organizationIds))
    .orderBy(externalWorkers.id)
    .limit(1);
  return worker?.id ?? null;
}
