// The knowledge base: Markdown articles every agent
// of a workspace can search and read. ApexBuild's own articles ship with the
// app (`app/knowledge/*.md`); the workspace's are written by its members on
// the Knowledge page. Shared by the API routes, the platform tools, the page
// and the MCP server.

/** Where an article comes from: the app's own, or the workspace's members. */
export type KnowledgeSource = "apex" | "workspace";

/** Built-in slugs start with this; workspace slugs may not. */
import type { AccessLevel } from "./access.ts";

/** A knowledge article's audience: the workspace's agents, or directors only. */
export type KnowledgeLevel = AccessLevel;

export const BUILTIN_SLUG_PREFIX = "apex-";

/** A slug: lowercase words joined by single dashes. */
export const KNOWLEDGE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const KNOWLEDGE_LIMITS = {
  /** One line. */
  title: 200,
  /** One line: what the article answers. */
  summary: 300,
  /** Markdown. `read_knowledge` returns it whole, so this caps its output too. */
  body: 50_000,
  slugMin: 2,
  slugMax: 80,
  /** Articles one workspace can have. */
  articles: 1_000,
  /** Characters of a search query. */
  query: 200,
  /** Results one search returns at most. */
  searchLimit: 20,
} as const;

/** Words of a query that count; the rest are ignored. */
export const MAX_QUERY_WORDS = 8;
/** Shorter words are ignored: they would prefix-match almost everything. */
export const MIN_QUERY_WORD_CHARS = 2;

/**
 * The words of `query` that search uses: letters and digits, lowercased, at
 * least `MIN_QUERY_WORD_CHARS` long, each once, at most `MAX_QUERY_WORDS`.
 * A query without any can't be searched.
 */
export function knowledgeQueryWords(query: string): string[] {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (word) => word.length >= MIN_QUERY_WORD_CHARS
  );
  return [...new Set(words)].slice(0, MAX_QUERY_WORDS);
}

/** True for a slug that names a built-in article (it may not exist). */
export const isBuiltinSlug = (slug: string) => slug.startsWith(BUILTIN_SLUG_PREFIX);

/** An article without its body: what lists show. */
export type KnowledgeListItem = {
  /** The article's id in URLs and tools, unique across both sources. */
  slug: string;
  source: KnowledgeSource;
  title: string;
  summary: string;
  /** Who may see it. Workspace agents only see `workspace`. */
  level: KnowledgeLevel;
  /** ISO time. For built-ins, when the app process loaded them. */
  updatedAt: string;
  /** The member's display name; null for built-ins and deleted accounts. */
  updatedBy: string | null;
};

/** An article with its Markdown body. */
export type KnowledgeArticle = KnowledgeListItem & {
  body: string;
  /** ISO time; for built-ins, the load time as `updatedAt`. */
  createdAt: string;
};

/** One search hit: the article, and the body around the matched words. */
export type KnowledgeSearchResult = KnowledgeListItem & {
  /** Plain text, empty when the body has no match. */
  excerpt: string;
};

/** `GET /api/workspaces/:workspace/knowledge` without `query`. */
export type KnowledgeListResponse = {
  /** The workspace's articles, most recently updated first. */
  workspace: KnowledgeListItem[];
  /** ApexBuild's articles, by title. */
  apex: KnowledgeListItem[];
};

/** `GET /api/workspaces/:workspace/knowledge?query=`. */
export type KnowledgeSearchResponse = {
  results: KnowledgeSearchResult[];
  /** More articles matched than `limit` let through. */
  more: boolean;
};

/**
 * One article as the account dashboard's Knowledge page lists it: the
 * workspace it belongs to, or null for ApexBuild's own articles.
 */
export type DashboardKnowledgeListItem = KnowledgeListItem & {
  workspace: { id: string; name: string; slug: string } | null;
};

/**
 * `GET /api/knowledge`: every article the account can see, grouped by who may
 * read it. Directors see both groups; workspace managers and workers see the
 * workspace-level articles of their workspace only.
 */
export type DashboardKnowledgeResponse = {
  /** Director knowledge: what only the account's director can read. */
  director: DashboardKnowledgeListItem[];
  /** Manager / worker knowledge: what workspace agents can read. */
  workspace: DashboardKnowledgeListItem[];
};

/** `POST /api/workspaces/:workspace/knowledge`. The slug is generated from the title. */
export type CreateKnowledgeRequest = {
  title: string;
  summary?: string;
  body?: string;
  /** Default `workspace`. Only workspace admins may write `director`. */
  level?: KnowledgeLevel;
};

/**
 * `PATCH /api/workspaces/:workspace/knowledge/:slug`. `updatedAt` is the
 * version the editor loaded: an article changed since then answers 409.
 */
export type UpdateKnowledgeRequest = {
  title?: string;
  summary?: string;
  body?: string;
  level?: KnowledgeLevel;
  updatedAt: string;
};

/** `POST`, `GET` and `PATCH` of one article. */
export type KnowledgeArticleResponse = { article: KnowledgeArticle };

/** The 409 of a `PATCH` whose `updatedAt` is stale: the article as it is now. */
export type KnowledgeConflictResponse = { error: string; article: KnowledgeArticle };
