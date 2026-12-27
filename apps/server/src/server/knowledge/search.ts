// Knowledge base search: Postgres full-text search
// over the workspace's articles and ApexBuild's, ranked in one statement.
// The `search_knowledge` tool and the Knowledge page both call
// `searchKnowledge`, so members see exactly what an agent would find.
//
// - The query is reduced to its words (letters and digits); the tsquery is
//   built from those words only, never from raw input, so nothing a caller
//   types is parsed as a tsquery operator.
// - Every word matches as a prefix (`deploy:*` finds "deploying").
// - Articles that match all words come first, then those that match any.
//   Within each group a match in the title outranks any match without one,
//   then a match in the summary outranks a body-only match, and more hits
//   rank higher. Ties go to the most recently updated article.
// - Text is indexed with `/`, `@`, and `.` or `:` before a letter or digit
//   read as spaces (`KNOWLEDGE_SPACES`), because Postgres' parser otherwise
//   keeps ".apex/deploy.yaml", "package.json" or "example.com" as one token
//   that neither "deploy" nor "yaml" would find.
// - The excerpt is taken from the body as written, so it keeps its "v1.2.0"
//   and its URLs. It is shown only when the body matched; when the only
//   matches sit inside such a token, it is the start of the body.
import { sql, type SQL } from "drizzle-orm";

import {
  KNOWLEDGE_LIMITS,
  knowledgeQueryWords,
  type KnowledgeLevel,
  type KnowledgeSearchResponse,
  type KnowledgeSearchResult,
  type KnowledgeSource,
} from "@apex/protocol/knowledge";

import type { Db, Tx } from "../db/index.ts";
import { builtinArticlesJson } from "./builtin.ts";
import { KnowledgeError } from "./errors.ts";

export const DEFAULT_SEARCH_LIMIT = 8;
/** An excerpt is cut to about this many characters. */
export const MAX_EXCERPT_CHARS = 300;

/** Who is searching, and how many results they want. */
export type SearchKnowledgeOptions = {
  /** The highest level the viewer may see: `director` sees both. Default `workspace`. */
  level: KnowledgeLevel;
  /** 1–20; default `DEFAULT_SEARCH_LIMIT`. */
  limit?: number;
};

/** The SQL condition a viewer at `level` puts on an article level column. */
const visibleLevel = (level: KnowledgeLevel, column: SQL): SQL =>
  level === "director" ? sql`true` : sql`${column} = 'workspace'`;

/**
 * What the search vector reads as a space: `/` and `@`, and `.` or `:`
 * before a letter or digit. File names, hosts and versions then split into
 * their words, while sentence punctuation stays for the excerpts. No
 * backslash, so it reads the same whatever `standard_conforming_strings` is.
 * `regexp_replace` is immutable, so the generated column in `db/schema.ts`
 * uses the same pattern; the two must stay in sync.
 */
export const KNOWLEDGE_SPACES = "[/@]|[.:](?=[[:alnum:]])";

/** `text` as the search vector indexes it. */
const indexed = (text: SQL) => sql`regexp_replace(${text}, ${sql.raw(`'${KNOWLEDGE_SPACES}'`)}, ' ', 'g')`;

/**
 * The weighted search vector of an article: title (A), summary (B), body (C).
 * The same expression as `knowledge_articles.search`, so built-in articles,
 * whose vector is computed per query, rank like stored ones.
 */
export function knowledgeVector(title: SQL, summary: SQL, body: SQL): SQL {
  return sql`setweight(to_tsvector('simple'::regconfig, ${indexed(title)}), 'A') || setweight(to_tsvector('simple'::regconfig, ${indexed(summary)}), 'B') || setweight(to_tsvector('simple'::regconfig, ${indexed(body)}), 'C')`;
}

/**
 * A tsquery source of `words` joined by `op`, each a quoted prefix lexeme,
 * optionally restricted to one weight. Words hold only letters and digits,
 * and quoting keeps even those from ever reading as operators.
 */
function tsquerySource(words: string[], op: "&" | "|", weight = ""): string {
  return words.map((word) => `'${word.replaceAll("'", "''")}':*${weight}`).join(` ${op} `);
}

type Row = {
  source: KnowledgeSource;
  slug: string;
  title: string;
  summary: string;
  level: string;
  updated_at: string | Date;
  updated_by: string | null;
  excerpt: string | null;
};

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

  const all = tsquerySource(words, "&");
  const any = tsquerySource(words, "|");
  // `ts_rank_cd` with equal weights counts hits; normalization 32 maps a
  // rank r to r / (r + 1), into [0, 1). One hit is 0.5, so with the tier
  // factors below a body-only match stays under 1, a summary match is in
  // [1, 3) and a title match is 3 or more: title > summary > body.
  const rank = (weight: "A" | "B" | "C") =>
    sql.raw(`ts_rank_cd('{1,1,1,1}', d.search, q.q_${weight.toLowerCase()}, 32)`);

  const rows = (await q.execute(sql`
    with q as (
      select
        to_tsquery('simple', ${all}) as q_all,
        to_tsquery('simple', ${any}) as q_any,
        to_tsquery('simple', ${tsquerySource(words, "|", "A")}) as q_a,
        to_tsquery('simple', ${tsquerySource(words, "|", "B")}) as q_b,
        to_tsquery('simple', ${tsquerySource(words, "|", "C")}) as q_c
    ),
    builtin as (
      select b.article as slug, b.title, b.summary, b.level, b.body, b.updated_at,
        ${knowledgeVector(sql`b.title`, sql`b.summary`, sql`b.body`)} as search
      from jsonb_to_recordset(${builtinArticlesJson()})
        as b(article text, title text, summary text, level text, body text, updated_at timestamptz)
    ),
    docs as (
      select 'workspace'::text as source, k.slug, k.title, k.summary, k.level, k.body, k.updated_at, k.updated_by, k.search
      from knowledge_articles k, q
      where ${workspaceId === null ? sql`false` : sql`k.workspace_id = ${workspaceId}`}
        and k.search @@ q.q_any
        and ${visibleLevel(level, sql`k.level`)}
      union all
      select 'apex'::text, b.slug, b.title, b.summary, b.level, b.body, b.updated_at, null, b.search
      from builtin b, q
      where b.search @@ q.q_any
        and ${visibleLevel(level, sql`b.level`)}
    ),
    ranked as (
      select d.source, d.slug, d.title, d.summary, d.level, d.body, d.updated_at, d.updated_by,
        d.search @@ q.q_all as all_match,
        d.search @@ q.q_c as body_match,
        6 * ${rank("A")} + 2 * ${rank("B")} + ${rank("C")} as rank
      from docs d, q
      order by all_match desc, rank desc, d.updated_at desc, d.slug
      limit ${take + 1}
    )
    select r.source, r.slug, r.title, r.summary, r.level, r.updated_by, u.name as updated_by_name,
      to_json(r.updated_at) #>> '{}' as updated_at,
      case when r.body_match then ts_headline('simple', r.body, q.q_any,
        'MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter=" … ", StartSel="", StopSel=""')
      end as excerpt
    from ranked r
    cross join q
    left join users u on u.id = r.updated_by
    order by r.all_match desc, r.rank desc, r.updated_at desc, r.slug
  `)) as unknown as (Omit<Row, "updated_by"> & { updated_by_name: string | null })[];

  const results: KnowledgeSearchResult[] = rows.slice(0, take).map((row) => ({
    slug: row.slug,
    source: row.source,
    title: row.title,
    summary: row.summary,
    level: row.level as KnowledgeLevel,
    updatedAt: new Date(row.updated_at).toISOString(),
    updatedBy: row.source === "workspace" ? (row.updated_by_name ?? null) : null,
    excerpt: excerptText(row.excerpt),
  }));
  return { results, more: rows.length > take };
}

/** A headline as one line of at most about `MAX_EXCERPT_CHARS` characters. */
function excerptText(headline: string | null): string {
  const text = (headline ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= MAX_EXCERPT_CHARS) return text;
  const cut = text.slice(0, MAX_EXCERPT_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${space > MAX_EXCERPT_CHARS / 2 ? cut.slice(0, space) : cut} …`;
}
