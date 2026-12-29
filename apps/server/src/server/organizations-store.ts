// Organizations (docs/architecture.md §5.7): they own workspaces, and people and
// workers are added to them. A member of an organization can open every
// workspace it has, with the same role in each.
//
// `organization_members` is what admins change. `workspace_members`, which
// every "may they open this workspace?" check reads, follows it:
// `syncWorkspaceAccess` runs in the transaction of each change here, and
// nothing else writes that table.
//
// Three invariants:
// - an organization keeps at least one admin;
// - an account's own organization (`personal_user_id`) has the account as an
//   admin;
// - an organization with workspaces or workers can't be deleted.
import { and, asc, eq, inArray, notExists, or, sql } from "drizzle-orm";

import {
  type Organization,
  type OrganizationDetailResponse,
  type OrganizationMember,
  type OrganizationMembership,
  type OrganizationRole,
  type OrganizationUser,
  ORGANIZATION_NAME_LIMIT,
} from "../lib/organizations/types.ts";
import { isWorkspaceAdmin, isWorkspaceRole } from "../lib/workspaces/types.ts";

import { db, ilike, isUuid, type Tx } from "./db/index.ts";
import {
  externalWorkers,
  organizationMembers,
  organizations,
  sessions,
  users,
  workers,
  workspaceMembers,
  workflows,
  workspaces,
} from "./db/schema.ts";
import { signal } from "./signals.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";
import { workerOf } from "./worker-organizations.ts";

export class OrganizationError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = "OrganizationError";
  }
}

// ---------------------------------------------------------------------------
// Who can open which workspace
// ---------------------------------------------------------------------------

/**
 * Make `workspace_members` say what the organization says, for all its
 * workspaces or for one: the only writer of that table. Whoever loses a
 * workspace can no longer accept a workflow handed to them there, and their
 * open event streams end (`access:<user>`). Their director sessions go on
 * without the workspace: one anchored there would still read its knowledge
 * and be deleted with it.
 */
export async function syncWorkspaceAccess(
  tx: Tx,
  organizationId: string,
  workspaceId?: string
): Promise<void> {
  const owned = tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.organizationId, organizationId),
        workspaceId ? eq(workspaces.id, workspaceId) : undefined
      )
    );
  const lost = await tx
    .delete(workspaceMembers)
    .where(
      and(
        inArray(workspaceMembers.workspaceId, owned),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(organizationMembers)
            .where(
              and(
                eq(organizationMembers.organizationId, organizationId),
                // Spelled out: Drizzle leaves the outer column unqualified here.
                sql`"organization_members"."user_id" = "workspace_members"."user_id"`
              )
            )
        )
      )
    )
    .returning({ workspaceId: workspaceMembers.workspaceId, userId: workspaceMembers.userId });
  for (const { workspaceId, userId } of lost) {
    await tx
      .update(workflows)
      .set({ handoverToId: null, handoverRequestedAt: null })
      .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.handoverToId, userId)));
    await tx
      .update(sessions)
      .set({ workspaceId: null })
      .where(
        and(eq(sessions.workspaceId, workspaceId), eq(sessions.userId, userId), eq(sessions.kind, "director"))
      );
    await signal(tx, { topic: `access:${userId}`, type: "access" });
  }
  await tx.run(sql`
    insert into workspace_members (workspace_id, user_id, role, created_at)
    select w.id, m.user_id, m.role, ${Date.now()}
    from workspaces w
    join organization_members m on m.organization_id = w.organization_id
    where w.organization_id = ${organizationId} ${workspaceId ? sql`and w.id = ${workspaceId}` : sql``}
    on conflict (workspace_id, user_id) do update
      set role = excluded.role
      where workspace_members.role <> excluded.role
  `);
}

// ---------------------------------------------------------------------------
// An account's own organization
// ---------------------------------------------------------------------------

/**
 * The organization a new account gets, named after them, with them as its
 * admin. Called in the transaction that creates the account.
 */
export async function createPersonalOrganization(
  tx: Tx,
  user: { id: string; name: string; email: string }
): Promise<string> {
  const name = (user.name.trim() || user.email.split("@")[0]).slice(0, ORGANIZATION_NAME_LIMIT);
  const [{ id }] = await tx
    .insert(organizations)
    .values({ name, personalUserId: user.id })
    .returning({ id: organizations.id });
  await tx.insert(organizationMembers).values({ organizationId: id, userId: user.id, role: "admin" });
  return id;
}

/**
 * The organization the user's new workspaces go to: their own, else the one
 * they have administered longest. Creates their own when they administer none,
 * because they left it.
 */
export async function defaultOrganization(tx: Tx, userId: string): Promise<string> {
  const [row] = await tx
    .select({ id: organizations.id })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(and(eq(organizationMembers.userId, userId), eq(organizationMembers.role, "admin")))
    .orderBy(
      sql`(${organizations.personalUserId} is ${userId}) desc`,
      asc(organizationMembers.createdAt),
      asc(organizations.id)
    )
    .limit(1);
  if (row) return row.id;
  const [user] = await tx
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new OrganizationError("Account not found", 404);
  return createPersonalOrganization(tx, user);
}

/** The account stopped being an admin of `organizationId`: it isn't their own any more. */
const disown = (tx: Tx, organizationId: string, userId: string) =>
  tx
    .update(organizations)
    .set({ personalUserId: null })
    .where(and(eq(organizations.id, organizationId), eq(organizations.personalUserId, userId)));

// ---------------------------------------------------------------------------
// Organizations
// ---------------------------------------------------------------------------

const toOrganization = (row: typeof organizations.$inferSelect): Organization => ({
  id: row.id,
  name: row.name,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

// Spelled out: Drizzle leaves a column inside a subquery unqualified.
const countOf = (table: "organization_members" | "workspaces" | "external_workers") =>
  sql<number>`(select count(*) from ${sql.identifier(table)} c where c.organization_id = "organizations"."id")`;
const memberships = (tx: Tx | ReturnType<typeof db>, userId: string) =>
  tx
    .select({
      organization: organizations,
      role: organizationMembers.role,
      members: countOf("organization_members"),
      workspaces: countOf("workspaces"),
      workers: countOf("external_workers"),
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .$dynamic()
    .where(eq(organizationMembers.userId, userId));

type MembershipRow = Awaited<ReturnType<typeof memberships>>[number];

const toMembership = (
  { organization, ...rest }: MembershipRow,
  userId: string
): OrganizationMembership => ({
  ...toOrganization(organization),
  ...rest,
  personal: organization.personalUserId === userId,
});

/**
 * The user's organizations: their own first, then by name. Someone who
 * administers none gets their own here, so there is always one to create a
 * workspace in.
 */
export async function listOrganizations(userId: string): Promise<OrganizationMembership[]> {
  const read = async () =>
    (
      await memberships(db(), userId).orderBy(
        sql`(${organizations.personalUserId} is ${userId}) desc`,
        asc(sql`lower(${organizations.name})`),
        asc(organizations.id)
      )
    ).map((row) => toMembership(row, userId));
  const list = await read();
  if (list.some((organization) => isWorkspaceAdmin(organization.role))) return list;
  await db().transaction((tx) => defaultOrganization(tx, userId));
  return read();
}

/** One of the user's organizations, or null when they aren't in it. */
export async function organizationMembership(
  userId: string,
  organizationId: string
): Promise<OrganizationMembership | null> {
  if (!isUuid(organizationId)) return null;
  const [row] = await memberships(db(), userId).where(
    and(eq(organizationMembers.userId, userId), eq(organizations.id, organizationId))
  );
  return row ? toMembership(row, userId) : null;
}

/** Every organization on the server, by name: what a server admin assigns workers to. */
export async function listServerOrganizations(): Promise<{ id: string; name: string }[]> {
  return db()
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .orderBy(asc(sql`lower(${organizations.name})`), asc(organizations.id));
}

/** The user's role in the organization, or null when they aren't in it. */
export async function organizationRole(
  tx: Tx,
  userId: string,
  organizationId: string
): Promise<OrganizationRole | null> {
  const [row] = await tx
    .select({ role: organizationMembers.role })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId)
      )
    );
  return row?.role ?? null;
}

/** An organization with its people, workspaces and workers, as its members see it. */
export async function organizationDetail(
  organization: OrganizationMembership
): Promise<OrganizationDetailResponse> {
  const [members, workspaceRows, workerRows] = await Promise.all([
    listOrganizationMembers(organization.id),
    db()
      .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
      .from(workspaces)
      .where(eq(workspaces.organizationId, organization.id))
      .orderBy(asc(sql`lower(${workspaces.name})`), asc(workspaces.id)),
    db()
      .select({ id: externalWorkers.id, provider: workers.provider, lastSeenAt: workers.lastSeenAt })
      .from(externalWorkers)
      .leftJoin(workers, eq(workers.id, externalWorkers.id))
      .where(eq(externalWorkers.organizationId, organization.id))
      .orderBy(asc(externalWorkers.id)),
  ]);
  return {
    organization,
    members,
    workspaces: workspaceRows,
    workers: workerRows.map(({ lastSeenAt, ...worker }) => ({
      ...worker,
      online: !!lastSeenAt && Date.now() - lastSeenAt.getTime() < WORKER_LEASE_MS,
    })),
  };
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new OrganizationError("Invalid JSON body", 400);
  }
  return body as Record<string, unknown>;
}

function parseName(value: unknown): string {
  const name =
    typeof value === "string" ? value.replaceAll("\u0000", "").replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > ORGANIZATION_NAME_LIMIT) {
    throw new OrganizationError(
      `Organization name must be between 1 and ${ORGANIZATION_NAME_LIMIT} characters`,
      400
    );
  }
  return name;
}

/** Create an organization. The creator becomes its admin. */
export async function createOrganization(
  userId: string,
  body: unknown
): Promise<OrganizationMembership> {
  const name = parseName(bodyObject(body).name);
  const id = await db().transaction(async (tx) => {
    const [row] = await tx
      .insert(organizations)
      .values({ name })
      .returning({ id: organizations.id });
    await tx.insert(organizationMembers).values({ organizationId: row.id, userId, role: "admin" });
    return row.id;
  });
  return (await organizationMembership(userId, id))!;
}

/** Rename an organization. Admins only (the route checks that). */
export async function renameOrganization(organizationId: string, body: unknown): Promise<void> {
  const name = parseName(bodyObject(body).name);
  await db()
    .update(organizations)
    .set({ name, updatedAt: new Date() })
    .where(eq(organizations.id, organizationId));
}

/**
 * Delete an organization that has nothing left in it. Admins only (the route
 * checks that). Workspaces are moved out or deleted first, and a server admin
 * gives its workers to another one: deleting it must never delete work, or turn
 * a worker public. Nobody deletes their own: it is where their workspaces go.
 */
export async function deleteOrganization(organizationId: string): Promise<void> {
  await db().transaction(async (tx) => {
    const [organization] = await tx
      .select({
        personalUserId: organizations.personalUserId,
        workspaces: countOf("workspaces"),
      })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    if (!organization) throw new OrganizationError("Organization not found", 404);
    if (organization.personalUserId) {
      throw new OrganizationError(
        "This organization was created with an account and stays with it.",
        409
      );
    }
    if (organization.workspaces) {
      throw new OrganizationError("Move its workspaces to another organization first, or delete them.", 409);
    }
    if (await workerOf(tx, [organizationId])) {
      throw new OrganizationError(
        "It still has workers. A server admin gives them to another organization first (Server settings → Workers).",
        409
      );
    }
    await tx.delete(organizations).where(eq(organizations.id, organizationId));
  });
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

const memberColumns = {
  userId: users.id,
  name: users.name,
  email: users.email,
  avatarUrl: users.avatarUrl,
  role: organizationMembers.role,
  joinedAt: organizationMembers.createdAt,
};

/** Everyone in the organization, admins first. */
export async function listOrganizationMembers(
  organizationId: string
): Promise<OrganizationMember[]> {
  const rows = await db()
    .select(memberColumns)
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(eq(organizationMembers.organizationId, organizationId))
    .orderBy(asc(organizationMembers.role), asc(sql`lower(${users.name})`), asc(users.email));
  return rows.map((row) => ({ ...row, joinedAt: row.joinedAt.toISOString() }));
}

async function readMember(
  tx: Tx,
  organizationId: string,
  userId: string
): Promise<OrganizationMember> {
  const [row] = await tx
    .select(memberColumns)
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId)
      )
    );
  if (!row) throw new OrganizationError("Member not found", 404);
  return { ...row, joinedAt: row.joinedAt.toISOString() };
}

/** `value` matched literally by LIKE/ILIKE (backslash is Postgres's default escape). */
const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

const USER_SEARCH_LIMIT = 10;
const USER_SEARCH_QUERY_LIMIT = 100;

/**
 * Accounts matching a name or email, leaving out everyone who is already in
 * the organization. Admins only (the route checks that).
 */
export async function searchOrganizationUsers(
  organizationId: string,
  query: string
): Promise<OrganizationUser[]> {
  const term = query
    .replaceAll("\u0000", "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, USER_SEARCH_QUERY_LIMIT);
  if (!term || !isUuid(organizationId)) return [];
  const like = `%${escapeLike(term)}%`;
  return db()
    .select({ id: users.id, name: users.name, email: users.email, avatarUrl: users.avatarUrl })
    .from(users)
    .where(
      and(
        or(ilike(users.name, like), ilike(users.email, like)),
        sql`not exists (
          select 1 from ${organizationMembers}
          where ${organizationMembers.organizationId} = ${organizationId}
            and ${organizationMembers.userId} = ${users.id}
        )`
      )
    )
    .orderBy(asc(sql`lower(${users.name})`), asc(users.email))
    .limit(USER_SEARCH_LIMIT);
}

function parseRole(value: unknown): OrganizationRole {
  if (!isWorkspaceRole(value)) {
    throw new OrganizationError('Role must be "admin" or "member".', 400);
  }
  return value;
}

/** Refuse to take the last admin away. */
async function assertAnotherAdmin(tx: Tx, organizationId: string): Promise<void> {
  const admins = await tx
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.role, "admin")
      )
    );
  if (admins.length <= 1) {
    throw new OrganizationError("An organization needs at least one admin.", 409);
  }
}

/**
 * Add an existing account to the organization: they can open all its
 * workspaces. Admins only (the route checks that). Adding someone again is a
 * 409.
 */
export async function addOrganizationMember(
  organizationId: string,
  body: unknown
): Promise<OrganizationMember> {
  const raw = bodyObject(body);
  const userId = raw.userId;
  if (typeof userId !== "string" || !isUuid(userId)) {
    throw new OrganizationError("Choose an account to add.", 400);
  }
  const role = raw.role === undefined ? "member" : parseRole(raw.role);
  return db().transaction(async (tx) => {
    const [account] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (!account) throw new OrganizationError("Account not found", 404);
    if (await organizationRole(tx, userId, organizationId)) {
      throw new OrganizationError("That account is already in this organization.", 409);
    }
    await tx.insert(organizationMembers).values({ organizationId, userId, role });
    await syncWorkspaceAccess(tx, organizationId);
    return readMember(tx, organizationId, userId);
  });
}

/** Change a member's role, in the organization and all its workspaces. The last admin stays one. */
export async function updateOrganizationMemberRole(
  organizationId: string,
  memberId: string,
  body: unknown
): Promise<OrganizationMember> {
  const role = parseRole(bodyObject(body).role);
  if (!isUuid(memberId)) throw new OrganizationError("Member not found", 404);
  return db().transaction(async (tx) => {
    const current = await organizationRole(tx, memberId, organizationId);
    if (!current) throw new OrganizationError("Member not found", 404);
    if (current === "admin" && role !== "admin") {
      await assertAnotherAdmin(tx, organizationId);
      await disown(tx, organizationId, memberId);
    }
    await tx
      .update(organizationMembers)
      .set({ role })
      .where(
        and(
          eq(organizationMembers.organizationId, organizationId),
          eq(organizationMembers.userId, memberId)
        )
      );
    await syncWorkspaceAccess(tx, organizationId);
    return readMember(tx, organizationId, memberId);
  });
}

/**
 * Remove a member. They keep the sessions and tasks they created, but lose
 * every workspace of the organization. The last admin can't be removed. False
 * when they weren't in it.
 */
export async function removeOrganizationMember(
  organizationId: string,
  memberId: string
): Promise<boolean> {
  if (!isUuid(memberId)) return false;
  return db().transaction(async (tx) => {
    const current = await organizationRole(tx, memberId, organizationId);
    if (!current) return false;
    if (current === "admin") {
      await assertAnotherAdmin(tx, organizationId);
      await disown(tx, organizationId, memberId);
    }
    await tx
      .delete(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, organizationId),
          eq(organizationMembers.userId, memberId)
        )
      );
    await syncWorkspaceAccess(tx, organizationId);
    return true;
  });
}
