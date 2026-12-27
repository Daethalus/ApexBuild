// Knowledge base search over the workspace's articles and ApexBuild's own.
// The `search_knowledge` tool and the Knowledge page both call
// `searchKnowledge`, so members see exactly what an agent would find.
//
// - The query is reduced to its words (letters and digits), so nothing a
//   caller types is parsed as a search operator.
// - Every word matches as a prefix ("deploy" finds "deploying"), and text is
//   split at everything that isn't a letter or digit, so "merge" finds
//   "apex-merges.md".
// - Articles that match all words come first, then those that match any.
//   Within each group a match in the title outranks any match without one,
//   then a match in the summary outranks a body-only match, and more hits
//   rank higher. Ties go to the most recently updated article.
//
// The full-text index (`knowledge_search`, kept by triggers) finds the
// workspace's candidates; the ranking runs here, the same for both sources.
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import {
  KNOWLEDGE_LIMITS,
  knowledgeQueryWords,
  type KnowledgeLevel,
  type KnowledgeSearchResponse,
  type KnowledgeSearchResult,
  type KnowledgeSource,
} from "@apex/protocol/knowledge";

import type { Db, Tx } from "../db/index.ts";
import { knowledgeArticles, users } from "../db/schema.ts";
import { builtinArticles } from "./builtin.ts";
import { KnowledgeError } from "./errors.ts";

export const DEFAULT_SEARCH_LIMIT = 8;
/** An excerpt is cut to about this many characters. */
export const MAX_EXCERPT_CHARS = 300;
/** Characters an excerpt shows before a match. */
const EXCERPT_LEAD_CHARS = 60;
/** Characters of each of an excerpt's two fragments. */
const FRAGMENT_CHARS = 145;

/** Who is searching, and how many results they want. */
export type SearchKnowledgeOptions = {
  /** The highest level the viewer may see: `director` sees both. Default `workspace`. */
  level: KnowledgeLevel;
  /** 1–20; default `DEFAULT_SEARCH_LIMIT`. */
  limit?: number;
};

type Candidate = {
  source: KnowledgeSource;
  slug: string;
  title: string;
  summary: string;
  level: KnowledgeLevel;
  body: string;
  updatedAt: Date;
  updatedBy: string | null;
};

type Token = { word: string; start: number; end: number };

function tokensOf(text: string): Token[] {
  return [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((match) => ({
    word: match[0].toLowerCase(),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/** The tokens of `text` that start with one of `words`, and which words those were. */
function hitsIn(text: string, words: string[]): { hits: Token[]; found: Set<string> } {
  const found = new Set<string>();
  const hits = tokensOf(text).filter((token) => {
    const matched = words.filter((word) => token.word.startsWith(word));
    for (const word of matched) found.add(word);
    return matched.length > 0;
  });
  return { hits, found };
}

/** Hits mapped into [0, 1): one is 0.5. */
const saturate = (hits: number) => hits / (hits + 1);

/** How well `article` matches, or null when it has none of the words. */
function rankOf(article: Candidate, words: string[]) {
  const title = hitsIn(article.title, words);
  const summary = hitsIn(article.summary, words);
  const body = hitsIn(article.body, words);
  const found = title.found.union(summary.found).union(body.found);
  if (!found.size) return null;
  return {
    article,
    all: found.size === words.length,
    // One hit is 0.5, so a body-only match stays under 1, a summary match is
    // in [1, 3) and a title match is 3 or more: title > summary > body.
    rank: 6 * saturate(title.hits.length) + 2 * saturate(summary.hits.length) + saturate(body.hits.length),
    excerpt: excerptOf(article.body, body.hits),
  };
}

/** Up to two fragments of `body` around its matches, on one line; empty without a match. */
function excerptOf(body: string, hits: Token[]): string {
  const [first] = hits;
  if (!first) return "";
  const fragments = [fragmentAt(body, first)];
  const second = hits.find((hit) => hit.start >= fragments[0]!.end);
  if (second) fragments.push(fragmentAt(body, second));
  return fragments
    .map(({ start, end }) => body.slice(start, end).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" … ");
}

/** The stretch of `body` around `hit`, cut at word boundaries. */
function fragmentAt(body: string, hit: Token): { start: number; end: number } {
  let start = Math.max(0, hit.start - EXCERPT_LEAD_CHARS);
  if (start > 0) {
    const space = body.slice(start, hit.start).search(/\s/);
    start = space === -1 ? hit.start : start + space + 1;
  }
  let end = Math.min(body.length, Math.max(hit.end, start + FRAGMENT_CHARS));
  if (end < body.length) {
    const space = body.slice(hit.end, end).search(/\s\S*$/);
    if (space !== -1) end = hit.end + space;
    end = Math.min(end, start + FRAGMENT_CHARS);
  }
  return { start, end };
}

/** The workspace's articles that have any of the words, as the full-text index finds them. */
async function workspaceCandidates(
  q: Tx | Db,
  workspaceId: string,
  words: string[],
  level: KnowledgeLevel
): Promise<Candidate[]> {
  // Words hold only letters and digits; quoted, they are never operators.
  const match = words.map((word) => `"${word}"*`).join(" OR ");
  const rows = await q
    .select({ article: knowledgeArticles, updatedByName: users.name })
    .from(knowledgeArticles)
    .leftJoin(users, eq(users.id, knowledgeArticles.updatedBy))
    .where(
      and(
        eq(knowledgeArticles.workspaceId, workspaceId),
        level === "director" ? undefined : eq(knowledgeArticles.level, "workspace"),
        inArray(
          knowledgeArticles.id,
          sql`(select article_id from knowledge_search where knowledge_search match ${match})`
        )
      )
    )
    .orderBy(desc(knowledgeArticles.updatedAt));
  return rows.map(({ article, updatedByName }) => ({
    source: "workspace",
    slug: article.slug,
    title: article.title,
    summary: article.summary,
    level: article.level,
    body: article.body,
    updatedAt: article.updatedAt,
    updatedBy: updatedByName,
  }));
}

/**
 * Search the workspace's articles and ApexBuild's for `query`, as a viewer at
 * `options.level` may see them: a workspace viewer sees only `workspace`
 * articles of both sources, a director sees both levels. At most
 * `options.limit` results; `more` says whether others matched. Throws a 400
 * `KnowledgeError` when the query has no word to search for.
 */
export async function searchKnowledge(
  q: Tx | Db,
  workspaceId: string | null,
  query: string,
  options?: SearchKnowledgeOptions
): Promise<KnowledgeSearchResponse> {
  const level = options?.level ?? "workspace";
  const words = knowledgeQueryWords(query);
  if (!words.length) throw new KnowledgeError("The query needs at least one word.", 400);
  const take = Math.max(
    1,
    Math.min(Math.floor(options?.limit ?? DEFAULT_SEARCH_LIMIT), KNOWLEDGE_LIMITS.searchLimit)
  );

  const builtin: Candidate[] = builtinArticles()
    .filter((article) => level === "director" || article.level === "workspace")
    .map(({ loadedAt, ...article }) => ({ ...article, source: "apex", updatedAt: loadedAt, updatedBy: null }));
  const candidates = [
    ...(workspaceId ? await workspaceCandidates(q, workspaceId, words, level) : []),
    ...builtin,
  ];
  const ranked = candidates
    .flatMap((article) => rankOf(article, words) ?? [])
    .sort(
      (a, b) =>
        Number(b.all) - Number(a.all) ||
        b.rank - a.rank ||
        b.article.updatedAt.getTime() - a.article.updatedAt.getTime() ||
        a.article.slug.localeCompare(b.article.slug)
    );
  return {
    results: ranked.slice(0, take).map(
      ({ article, excerpt }): KnowledgeSearchResult => ({
        slug: article.slug,
        source: article.source,
        title: article.title,
        summary: article.summary,
        level: article.level,
        updatedAt: article.updatedAt.toISOString(),
        updatedBy: article.updatedBy,
        excerpt,
      })
    ),
    more: ranked.length > take,
  };
}
