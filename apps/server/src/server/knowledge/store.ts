// The knowledge base's articles: the
// workspace's own, in `knowledge_articles`, and ApexBuild's, from
// `builtin.ts`. Members of any role write the workspace's articles; managers
// can also write them through platform tools after the user confirms the
// exact call (§2.4). Every query is scoped by the workspace the caller
// resolved from the URL or the calling run, never from input.
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";

import { type AccessLevel, isAccessLevel } from "@apex/protocol/access";
import {
  BUILTIN_SLUG_PREFIX,
  type CreateKnowledgeRequest,
  type DashboardKnowledgeListItem,
  type DashboardKnowledgeResponse,
  isBuiltinSlug,
  KNOWLEDGE_LIMITS,
  KNOWLEDGE_SLUG,
  type KnowledgeArticle,
  type KnowledgeListItem,
  type KnowledgeListResponse,
  type KnowledgeLevel,
  type UpdateKnowledgeRequest,
} from "@apex/protocol/knowledge";

import { isWorkspaceAdmin, type WorkspaceRole } from "../../lib/workspaces/types.ts";

import { db, type Db, isUniqueViolation, type Tx } from "../db/index.ts";
import {
  knowledgeArticles,
  type KnowledgeArticleRow,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { type BuiltinArticle, builtinArticle, builtinArticles } from "./builtin.ts";
import { KnowledgeError } from "./errors.ts";

export { KnowledgeError } from "./errors.ts";

/**
 * Slugs a workspace article can't take: the Knowledge page's own routes
 * (`/knowledge/new`). Generated slugs skip them as if they were taken.
 */
const RESERVED_SLUGS = new Set(["new"]);

/** A generated slug starting with "apex-" gets this in front instead. */
const RESERVED_PREFIX_REPLACEMENT = "workspace-";

const fromBuiltin = (article: BuiltinArticle): KnowledgeArticle => ({
  slug: article.slug,
  source: "apex",
  title: article.title,
  summary: article.summary,
  level: article.level,
  body: article.body,
  createdAt: article.loadedAt.toISOString(),
  updatedAt: article.loadedAt.toISOString(),
  updatedBy: null,
});

const listItem = ({ body: _body, createdAt: _createdAt, ...item }: KnowledgeArticle): KnowledgeListItem => item;

const toArticle = (row: KnowledgeArticleRow, updatedBy: string | null): KnowledgeArticle => ({
  slug: row.slug,
  source: "workspace",
  title: row.title,
  summary: row.summary,
  level: row.level,
  body: row.body,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  updatedBy,
});

/** The columns of an article and its last editor's name. */
const articleColumns = { row: knowledgeArticles, updatedBy: users.name };

/**
 * The built-in articles a viewer at `level` may see: a director sees both
 * levels, a workspace viewer only `workspace`. `apex-agents` is director-only.
 */
export function visibleBuiltinArticles(level: KnowledgeLevel): BuiltinArticle[] {
  return builtinArticles().filter(
    (article) => level === "director" || article.level === "workspace"
  );
}

/**
 * The level a workspace page viewer with `role` may see. Workspace admins
 * manage director-level articles too; members see the workspace level only.
 */
export function viewerLevel(role: WorkspaceRole): KnowledgeLevel {
  return isWorkspaceAdmin(role) ? "director" : "workspace";
}

/**
 * The `level` a create/update request names, validated with `isAccessLevel`.
 * Undefined when it doesn't name one. Throws a 400 `KnowledgeError`.
 */
export function requestedKnowledgeLevel(body: unknown): KnowledgeLevel | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const value = (body as Record<string, unknown>).level;
  return value === undefined ? undefined : normalizeLevel(value);
}

/** ApexBuild's articles the viewer may see, by title, without bodies. */
export function listBuiltinArticles(level: KnowledgeLevel = "workspace"): KnowledgeListItem[] {
  return visibleBuiltinArticles(level).map((article) => listItem(fromBuiltin(article)));
}

/**
 * Every article of the workspace (most recently updated first) and ApexBuild's
 * (by title), without bodies, as a viewer at `level` may see them.
 */
export async function listKnowledge(
  workspaceId: string,
  level: KnowledgeLevel = "workspace"
): Promise<KnowledgeListResponse> {
  const rows = await db()
    .select({
      slug: knowledgeArticles.slug,
      title: knowledgeArticles.title,
      summary: knowledgeArticles.summary,
      level: knowledgeArticles.level,
      updatedAt: knowledgeArticles.updatedAt,
      updatedBy: users.name,
    })
    .from(knowledgeArticles)
    .leftJoin(users, eq(users.id, knowledgeArticles.updatedBy))
    .where(
      level === "director"
        ? eq(knowledgeArticles.workspaceId, workspaceId)
        : and(
            eq(knowledgeArticles.workspaceId, workspaceId),
            eq(knowledgeArticles.level, "workspace")
          )
    )
    .orderBy(desc(knowledgeArticles.updatedAt), knowledgeArticles.slug);
  return {
    workspace: rows.map((row) => ({
      slug: row.slug,
      source: "workspace",
      title: row.title,
      summary: row.summary,
      level: row.level,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy ?? null,
    })),
    apex: listBuiltinArticles(level),
  };
}

/**
 * The account dashboard's knowledge directory:
 * every article the caller may see, grouped by who may read it. A director
 * sees both levels; workspace managers and workers only see `workspace`. The
 * dashboard mirrors that split: `director` holds the director-level articles
 * (built-ins and those of the workspaces the caller administers), `workspace`
 * holds the manager / worker articles of every workspace the caller belongs
 * to. Nothing from a workspace the caller isn't a member of is included.
 */
export async function listDashboardKnowledge(
  userId: string
): Promise<DashboardKnowledgeResponse> {
  const memberships = await db()
    .select({
      id: workspaces.id,
      name: workspaces.name,
      slug: workspaces.slug,
      role: workspaceMembers.role,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaceMembers.userId, userId));

  const workspaceIds = memberships.map((workspace) => workspace.id);
  const rows = workspaceIds.length
    ? await db()
        .select({
          workspaceId: knowledgeArticles.workspaceId,
          slug: knowledgeArticles.slug,
          title: knowledgeArticles.title,
          summary: knowledgeArticles.summary,
          level: knowledgeArticles.level,
          updatedAt: knowledgeArticles.updatedAt,
          updatedBy: users.name,
        })
        .from(knowledgeArticles)
        .leftJoin(users, eq(users.id, knowledgeArticles.updatedBy))
        .where(inArray(knowledgeArticles.workspaceId, workspaceIds))
        .orderBy(desc(knowledgeArticles.updatedAt), knowledgeArticles.slug)
    : [];

  const byWorkspace = new Map(memberships.map((workspace) => [workspace.id, workspace]));
  const director: DashboardKnowledgeListItem[] = [];
  const workspace: DashboardKnowledgeListItem[] = [];
  for (const row of rows) {
    const scope = byWorkspace.get(row.workspaceId);
    if (!scope) continue;
    // A member who isn't a workspace admin doesn't see that workspace's
    // director-level articles, exactly as the workspace Knowledge page hides
    // them (viewerLevel in this file).
    if (row.level === "director" && !isWorkspaceAdmin(scope.role)) continue;
    const item: DashboardKnowledgeListItem = {
      slug: row.slug,
      source: "workspace",
      title: row.title,
      summary: row.summary,
      level: row.level,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy ?? null,
      workspace: { id: scope.id, name: scope.name, slug: scope.slug },
    };
    (row.level === "director" ? director : workspace).push(item);
  }

  // ApexBuild's own articles belong to no workspace and are visible to both
  // audiences at their level: the director gets both levels, managers and
  // workers only the workspace ones.
  for (const item of listBuiltinArticles("director")) {
    const entry: DashboardKnowledgeListItem = { ...item, workspace: null };
    (entry.level === "director" ? director : workspace).push(entry);
  }

  return { director, workspace };
}

/**
 * The titles of the workspace's articles for the environment text, most
 * recently updated first, at most `limit` of them, and how many there are.
 */
export async function workspaceArticleTitles(
  q: Tx | Db,
  workspaceId: string,
  limit: number,
  level?: AccessLevel
): Promise<{ titles: { slug: string; title: string }[]; total: number }> {
  const where = level
    ? and(
        eq(knowledgeArticles.workspaceId, workspaceId),
        // A director sees both levels; workspace agents only their own.
        level === "director"
          ? inArray(knowledgeArticles.level, ["workspace", "director"])
          : eq(knowledgeArticles.level, "workspace")
      )
    : eq(knowledgeArticles.workspaceId, workspaceId);
  const [titles, [counted]] = await Promise.all([
    q
      .select({ slug: knowledgeArticles.slug, title: knowledgeArticles.title })
      .from(knowledgeArticles)
      .where(where)
      .orderBy(desc(knowledgeArticles.updatedAt), knowledgeArticles.slug)
      .limit(limit),
    q.select({ total: count() }).from(knowledgeArticles).where(where),
  ]);
  return { titles, total: counted?.total ?? titles.length };
}

/**
 * One article, built-in or the workspace's, with its body, as a viewer at
 * `level` may see it. Null when there is none or its level is above the
 * viewer's: a workspace viewer never reads a director article.
 */
export async function getKnowledgeArticle(
  workspaceId: string | null,
  slug: string,
  level: KnowledgeLevel = "workspace",
  q: Tx | Db = db()
): Promise<KnowledgeArticle | null> {
  if (isBuiltinSlug(slug)) {
    const builtin = builtinArticle(slug);
    if (!builtin) return null;
    if (level !== "director" && builtin.level !== "workspace") return null;
    return fromBuiltin(builtin);
  }
  if (!workspaceId || !KNOWLEDGE_SLUG.test(slug)) return null;
  const [found] = await q
    .select(articleColumns)
    .from(knowledgeArticles)
    .leftJoin(users, eq(users.id, knowledgeArticles.updatedBy))
    .where(
      and(
        eq(knowledgeArticles.workspaceId, workspaceId),
        eq(knowledgeArticles.slug, slug),
        level === "director" ? undefined : eq(knowledgeArticles.level, "workspace")
      )
    );
  return found ? toArticle(found.row, found.updatedBy) : null;
}

/** Create a workspace article as `userId`. Its slug is generated from the title. */
export async function createKnowledgeArticle(
  workspaceId: string,
  userId: string,
  body: unknown
): Promise<KnowledgeArticle> {
  const input = asObject(body) as CreateKnowledgeRequest;
  const title = normalizeTitle(input.title);
  const summary = input.summary === undefined ? "" : normalizeSummary(input.summary);
  const text = input.body === undefined ? "" : normalizeBody(input.body);
  const level = requestedKnowledgeLevel(input) ?? "workspace";
  const base = slugFromTitle(title);

  return db().transaction(async (tx) => {
    // Creates in one workspace take turns, so the cap and the slug's suffix
    // are decided on what is really there.
    const [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!workspace) throw new KnowledgeError("Workspace not found", 404);
    const [counted] = await tx
      .select({ total: count() })
      .from(knowledgeArticles)
      .where(eq(knowledgeArticles.workspaceId, workspaceId));
    if ((counted?.total ?? 0) >= KNOWLEDGE_LIMITS.articles) {
      throw new KnowledgeError(
        `A workspace can have at most ${KNOWLEDGE_LIMITS.articles} articles. Delete some first.`,
        400
      );
    }
    const slug = await freeSlug(tx, workspaceId, base);
    const now = new Date();
    try {
      const [row] = await tx
        .insert(knowledgeArticles)
        .values({
          workspaceId,
          slug,
          title,
          summary,
          body: text,
          level,
          createdBy: userId,
          updatedBy: userId,
          // Set here, in milliseconds like the `updatedAt` the editor sends
          // back, so the version check compares like with like.
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return toArticle(row, await userName(tx, userId));
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new KnowledgeError("An article with that title was just created. Try again.", 409);
      }
      throw err;
    }
  });
}

/**
 * Update a workspace article as `userId`. `updatedAt` must be the version the
 * editor loaded: if the article changed since, nothing is written and the
 * 409 carries the article as it is now. ApexBuild's articles answer 403.
 * `options.level` restricts the update to articles of that level (the manager
 * tools only change `workspace` articles); null when none matches.
 */
export async function updateKnowledgeArticle(
  workspaceId: string,
  userId: string,
  slug: string,
  body: unknown,
  options?: { level?: KnowledgeLevel }
): Promise<KnowledgeArticle | null> {
  if (isBuiltinSlug(slug)) throw builtinReadOnly();
  const input = asObject(body) as UpdateKnowledgeRequest;
  if (
    input.title === undefined &&
    input.summary === undefined &&
    input.body === undefined &&
    input.level === undefined
  ) {
    throw new KnowledgeError("Provide `title`, `summary`, `body` or `level`.", 400);
  }
  if (typeof input.updatedAt !== "string" || Number.isNaN(Date.parse(input.updatedAt))) {
    throw new KnowledgeError(
      "`updatedAt` must be the article's `updatedAt` as you loaded it, so a concurrent edit isn't overwritten.",
      400
    );
  }
  const title = input.title === undefined ? undefined : normalizeTitle(input.title);
  const summary = input.summary === undefined ? undefined : normalizeSummary(input.summary);
  const text = input.body === undefined ? undefined : normalizeBody(input.body);
  const level = requestedKnowledgeLevel(input);
  if (!KNOWLEDGE_SLUG.test(slug)) return null;

  return db().transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(knowledgeArticles)
      .where(
        and(
          eq(knowledgeArticles.workspaceId, workspaceId),
          eq(knowledgeArticles.slug, slug),
          options?.level ? eq(knowledgeArticles.level, options.level) : undefined
        )
      );
    if (!current) return null;
    if (current.updatedAt.getTime() !== Date.parse(input.updatedAt)) {
      const article = toArticle(current, current.updatedBy ? await userName(tx, current.updatedBy) : null);
      const who = article.updatedBy ? ` by ${article.updatedBy}` : "";
      throw new KnowledgeError(
        `The article was changed${who} since you loaded it. Reload it and apply your changes again.`,
        409,
        article
      );
    }
    const patch: Partial<typeof knowledgeArticles.$inferInsert> = {};
    if (title !== undefined && title !== current.title) patch.title = title;
    if (summary !== undefined && summary !== current.summary) patch.summary = summary;
    if (text !== undefined && text !== current.body) patch.body = text;
    if (level !== undefined && level !== current.level) patch.level = level;
    if (!Object.keys(patch).length) {
      return toArticle(current, current.updatedBy ? await userName(tx, current.updatedBy) : null);
    }
    // Always later than the version it replaces, even within the same
    // millisecond, so the next stale `updatedAt` can't match by accident.
    const now = new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1));
    const [row] = await tx
      .update(knowledgeArticles)
      .set({ ...patch, updatedBy: userId, updatedAt: now })
      .where(eq(knowledgeArticles.id, current.id))
      .returning();
    return toArticle(row, await userName(tx, userId));
  });
}

/**
 * Delete a workspace article for good. False when there is none; ApexBuild's
 * answer 403. `options.level` restricts it to articles of that level.
 */
export async function deleteKnowledgeArticle(
  workspaceId: string,
  slug: string,
  options?: { level?: KnowledgeLevel }
): Promise<boolean> {
  if (isBuiltinSlug(slug)) throw builtinReadOnly();
  if (!KNOWLEDGE_SLUG.test(slug)) return false;
  const deleted = await db()
    .delete(knowledgeArticles)
    .where(
      and(
        eq(knowledgeArticles.workspaceId, workspaceId),
        eq(knowledgeArticles.slug, slug),
        options?.level ? eq(knowledgeArticles.level, options.level) : undefined
      )
    )
    .returning({ id: knowledgeArticles.id });
  return deleted.length > 0;
}

const builtinReadOnly = () =>
  new KnowledgeError("ApexBuild's articles are part of the app and can't be edited here.", 403);

/**
 * The slug a new article titled `title` starts from: its words in lowercase
 * ASCII, accents removed, joined by dashes, never starting with "apex-".
 */
export function slugFromTitle(title: string): string {
  let slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "apex" || slug.startsWith(BUILTIN_SLUG_PREFIX)) {
    slug = `${RESERVED_PREFIX_REPLACEMENT}${slug}`;
  }
  slug = trimSlug(slug, KNOWLEDGE_LIMITS.slugMax);
  return slug.length >= KNOWLEDGE_LIMITS.slugMin ? slug : "article";
}

/** `slug` cut to `max` characters, never ending in a dash. */
function trimSlug(slug: string, max: number): string {
  return slug.slice(0, max).replace(/-+$/, "");
}

/** The longest suffix a slug can get: "-1001", with the article cap of 1 000. */
const MAX_SUFFIX_CHARS = 6;

/** `base`, or `base-2`, `base-3`…: the first one the workspace doesn't use yet. */
async function freeSlug(tx: Tx, workspaceId: string, base: string): Promise<string> {
  const taken = new Set(
    (
      await tx
        .select({ slug: knowledgeArticles.slug })
        .from(knowledgeArticles)
        .where(
          and(
            eq(knowledgeArticles.workspaceId, workspaceId),
            sql`starts_with(${knowledgeArticles.slug}, ${base.slice(0, KNOWLEDGE_LIMITS.slugMax - MAX_SUFFIX_CHARS)})`
          )
        )
    ).map((row) => row.slug)
  );
  const free = (slug: string) => !taken.has(slug) && !RESERVED_SLUGS.has(slug);
  if (free(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const slug = `${trimSlug(base, KNOWLEDGE_LIMITS.slugMax - suffix.length)}${suffix}`;
    if (free(slug)) return slug;
  }
}

async function userName(q: Tx | Db, userId: string): Promise<string | null> {
  const [user] = await q.select({ name: users.name }).from(users).where(eq(users.id, userId));
  return user?.name ?? null;
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new KnowledgeError("Invalid JSON body", 400);
  }
  return body as Record<string, unknown>;
}

/** A one-line field: NUL removed, whitespace (newlines too) collapsed. */
function oneLine(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new KnowledgeError(`\`${field}\` must be a string`, 400);
  const text = value.replaceAll("\u0000", "").replace(/\s+/g, " ").trim();
  if (text.length > max) {
    throw new KnowledgeError(`\`${field}\` must be at most ${max} characters`, 400);
  }
  return text;
}

function normalizeTitle(value: unknown): string {
  const title = oneLine(value, "title", KNOWLEDGE_LIMITS.title);
  if (!title) throw new KnowledgeError("`title` must not be empty", 400);
  return title;
}

const normalizeSummary = (value: unknown) => oneLine(value, "summary", KNOWLEDGE_LIMITS.summary);

const normalizeLevel = (value: unknown): KnowledgeLevel => {
  if (value === undefined) return "workspace";
  if (!isAccessLevel(value)) {
    throw new KnowledgeError('`level` must be "workspace" or "director"', 400);
  }
  return value;
};

function normalizeBody(value: unknown): string {
  if (typeof value !== "string") throw new KnowledgeError("`body` must be a string", 400);
  const body = value.replaceAll("\u0000", "").trim();
  if (body.length > KNOWLEDGE_LIMITS.body) {
    throw new KnowledgeError(`\`body\` must be at most ${KNOWLEDGE_LIMITS.body} characters`, 400);
  }
  return body;
}
