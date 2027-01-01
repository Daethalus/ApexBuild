// Whose work a worker takes (docs/architecture.md §5.7). A worker given to an
// organization takes only what that organization's workspaces queue: runs and
// model checks. One without an organization is public and takes everybody's;
// the built-in worker always is. A workspace can choose among the workers that
// are there for it, and then no other takes its work. And a manager can choose
// one of those for a subagent.
//
// Every place that hands out work or explains why it waits asks these
// conditions, so they can't disagree.
import { eq, inArray, sql, type AnyColumn, type SQL } from "drizzle-orm";

import { isLocalMode } from "./config.ts";
import { db, type Tx } from "./db/index.ts";
import { externalWorkers, modelDiscoveries, runs, sessions, workers, workspaceMembers, workspaces } from "./db/schema.ts";

type OrganizationOfWorker = string | null | AnyColumn;

/** What decides whose work a worker takes. */
export type ServingWorker = { id: string | AnyColumn; organizationId: OrganizationOfWorker };

/**
 * The worker of a row in a query on `workers` that left-joins
 * `external_workers`: the built-in one has no row there, so it is public.
 */
export const joinedWorker: ServingWorker = { id: workers.id, organizationId: externalWorkers.organizationId };

export async function servingWorker(q: Tx | ReturnType<typeof db>, id: string): Promise<ServingWorker> {
  const [worker] = await q
    .select({ organizationId: externalWorkers.organizationId })
    .from(externalWorkers)
    .where(eq(externalWorkers.id, id));
  return { id, organizationId: worker?.organizationId ?? null };
}

/** `inOrganization`, asked of a worker: true for a public one. */
function serves(organization: OrganizationOfWorker, inOrganization: (id: SQL) => SQL): SQL {
  if (organization === null) return sql`true`;
  if (typeof organization === "string") return inOrganization(sql`${organization}`);
  return sql`(${organization} is null or ${inOrganization(sql`${organization}`)})`;
}

/**
 * The workspace didn't choose its workers, or this is one of them. `local` mode
 * has a single worker and nowhere to choose, also when the data directory was a
 * server's before.
 */
const chosenBy = (workspaceId: AnyColumn | SQL, worker: ServingWorker) =>
  isLocalMode()
    ? sql`true`
    : sql`exists (
    select 1 from workspaces choosing
    where choosing.id = ${workspaceId}
      and (choosing.workers is null or ${worker.id} in (select value from json_each(choosing.workers)))
  )`;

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
export const servesWorkspace = (worker: ServingWorker, workspaceId: string | AnyColumn) =>
  sql`(${serves(worker.organizationId, (org) => workspaceIn(sql`${workspaceId}`, org))}
    and ${chosenBy(sql`${workspaceId}`, worker)})`;

/** The worker takes work of an account that belongs to no workspace: it is in an organization of theirs. */
export const servesUser = (worker: ServingWorker, userId: string) =>
  serves(worker.organizationId, (org) => userIn(sql`${userId}`, org));

/** The worker takes the owner's work: the workspace's, or without one the account's. */
export const servesOwner = (worker: ServingWorker, owner: { userId: string; workspaceId: string | null }) =>
  owner.workspaceId ? servesWorkspace(worker, owner.workspaceId) : servesUser(worker, owner.userId);

/** A run queued for an account's director. */
export const isDirectorRun = sql`${runs.assignment} ->> 'role' = 'director'`;

/** The run's session is no subagent whose manager chose another worker. `local` mode has only one. */
const placedOn = (worker: ServingWorker) =>
  isLocalMode()
    ? sql`true`
    : sql`not exists (
    select 1 from subagents placed
    where placed.session_id = ${sessions.id} and placed.worker <> ${worker.id}
  )`;

/**
 * The worker takes the run in `runs`, joined to `sessions`. A director works
 * for its user across all their workspaces, not for the one its session
 * happens to be anchored to. So an organization's worker runs it only when
 * all of them are that organization's: the run would hand it the others'. And
 * what one workspace chose doesn't count for it.
 */
export const servesRun = (worker: ServingWorker) =>
  sql`case when ${isDirectorRun}
      then ${serves(worker.organizationId, (org) => sql`${userIn(sessions.userId, org)} and not ${worksElsewhere(sessions.userId, org)}`)}
      else ${servesWorkspace(worker, sessions.workspaceId)} and ${placedOn(worker)} end`;

/**
 * The worker takes the check in `model_discoveries`. One asked for in account
 * settings names no workspace: any of the user's organizations' workers may
 * run it.
 */
export const servesCheck = (worker: ServingWorker) =>
  sql`case when ${modelDiscoveries.workspaceId} is null
      then ${serves(worker.organizationId, (org) => userIn(modelDiscoveries.userId, org))}
      else ${servesWorkspace(worker, modelDiscoveries.workspaceId)} end`;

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
