// ApexBuild's own knowledge base articles: one
// Markdown file per article in `app/knowledge/`, named by its slug. They are
// read once per process and never stored in the database: search passes them
// to Postgres as a parameter (`search.ts`), so each app container searches
// exactly the articles it ships.
//
// A file starts with a front matter of two `key: value` lines:
//
//   ---
//   title: Deploying a session's app (.apex/deploy.yaml)
//   summary: How Deploy to sandbox builds and serves a session's repository.
//   ---
//
// The format is fixed, so it is parsed by hand (no YAML dependency).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { isAccessLevel } from "@apex/protocol/access";
import {
  BUILTIN_SLUG_PREFIX,
  KNOWLEDGE_LIMITS,
  KNOWLEDGE_SLUG,
  type KnowledgeLevel,
} from "@apex/protocol/knowledge";

export type BuiltinArticle = {
  slug: string;
  title: string;
  summary: string;
  /** Who may read it: workspace agents, or the account's director. */
  level: KnowledgeLevel;
  /** Markdown, without the front matter. */
  body: string;
  /** When this process loaded the file: the article's `updatedAt`. */
  loadedAt: Date;
};

/** All built-in articles together stay under this, because search sends them as a parameter. */
export const MAX_BUILTIN_BYTES = 200 * 1024;

/** The folder the app ships its articles in: `/repo/app/knowledge` in the image, `app/knowledge` in development. */
export const BUILTIN_DIR = path.join(process.cwd(), "knowledge");

/** A file in `app/knowledge/` that breaks the format or a limit. */
export class BuiltinArticleError extends Error {
  constructor(file: string, problem: string) {
    super(`app/knowledge/${file}: ${problem}`);
    this.name = "BuiltinArticleError";
  }
}

const FRONT_MATTER_KEYS = ["title", "summary", "level"] as const;

/** One file's article. Throws `BuiltinArticleError` naming the file and the problem. */
export function parseBuiltinArticle(
  file: string,
  text: string,
  loadedAt: Date = new Date()
): BuiltinArticle {
  const fail = (problem: string): never => {
    throw new BuiltinArticleError(file, problem);
  };
  if (!file.endsWith(".md")) fail("articles are .md files.");
  const slug = file.slice(0, -".md".length);
  if (!slug.startsWith(BUILTIN_SLUG_PREFIX)) {
    fail(`the file name is the article's slug, and must start with "${BUILTIN_SLUG_PREFIX}".`);
  }
  if (
    !KNOWLEDGE_SLUG.test(slug) ||
    slug.length < KNOWLEDGE_LIMITS.slugMin ||
    slug.length > KNOWLEDGE_LIMITS.slugMax
  ) {
    fail(
      `"${slug}" isn't a slug: lowercase letters and digits joined by single dashes, ${KNOWLEDGE_LIMITS.slugMin}–${KNOWLEDGE_LIMITS.slugMax} characters.`
    );
  }

  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") fail('the file must start with a "---" front matter line.');
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end === -1) fail('the front matter has no closing "---" line.');

  const fields = new Map<string, string>();
  for (const [index, line] of lines.slice(1, end).entries()) {
    if (!line.trim()) continue;
    const entry = /^([a-z]+):\s*(.*)$/.exec(line);
    if (!entry) fail(`front matter line ${index + 2} isn't "key: value".`);
    const [, key, value] = entry!;
    if (!(FRONT_MATTER_KEYS as readonly string[]).includes(key)) {
      fail(`unknown front matter key "${key}": only title, summary and level.`);
    }
    if (fields.has(key)) fail(`duplicate front matter key "${key}".`);
    fields.set(key, value.trim());
  }
  const title = fields.get("title") ?? fail("the front matter has no title.");
  const summary = fields.get("summary") ?? fail("the front matter has no summary.");
  const rawLevel = fields.get("level") ?? "workspace";
  if (!isAccessLevel(rawLevel)) fail('the level must be "workspace" or "director".');
  const level = rawLevel as KnowledgeLevel;
  if (!title) fail("the title is empty.");
  if (title.length > KNOWLEDGE_LIMITS.title) {
    fail(`the title is longer than ${KNOWLEDGE_LIMITS.title} characters.`);
  }
  if (summary.length > KNOWLEDGE_LIMITS.summary) {
    fail(`the summary is longer than ${KNOWLEDGE_LIMITS.summary} characters.`);
  }

  const body = lines.slice(end + 1).join("\n").trim();
  if (!body) fail("the article has no body.");
  if (body.length > KNOWLEDGE_LIMITS.body) {
    fail(`the body is longer than ${KNOWLEDGE_LIMITS.body} characters.`);
  }
  return { slug, title, summary, level, body, loadedAt };
}

/**
 * Every article in `dir`, by title. `strict` (development and tests) throws
 * on the first bad file and when the set is over `MAX_BUILTIN_BYTES`;
 * otherwise (production) a bad file is logged and skipped, so one broken
 * article can't take the app down.
 */
export function loadBuiltinArticles(
  dir: string,
  options: { strict: boolean; log?: (message: string) => void }
): BuiltinArticle[] {
  const log = options.log ?? ((message: string) => console.error(`[knowledge] ${message}`));
  let files: string[];
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".md"));
  } catch (err) {
    if (options.strict) throw err;
    log(`Couldn't read ${dir}: ${err instanceof Error ? err.message : String(err)}. No built-in articles.`);
    return [];
  }

  const loadedAt = new Date();
  const articles: BuiltinArticle[] = [];
  let bytes = 0;
  for (const file of files.sort()) {
    try {
      const text = readFileSync(path.join(dir, file), "utf8");
      const article = parseBuiltinArticle(file, text, loadedAt);
      bytes += Buffer.byteLength(text);
      articles.push(article);
    } catch (err) {
      if (options.strict) throw err;
      log(`${err instanceof Error ? err.message : String(err)} The article is skipped.`);
    }
  }
  if (bytes > MAX_BUILTIN_BYTES) {
    const problem = `The built-in articles take ${bytes} bytes, more than ${MAX_BUILTIN_BYTES}: search sends them with every query.`;
    if (options.strict) throw new Error(problem);
    log(problem);
  }
  return articles.sort((a, b) => a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug));
}

type Loaded = { articles: BuiltinArticle[]; bySlug: Map<string, BuiltinArticle>; json: string };

// Kept on globalThis so the module instances Next.js creates per route share one copy.
const globalKnowledge = globalThis as unknown as { __apexBuiltinKnowledge?: Loaded };

function loaded(): Loaded {
  if (globalKnowledge.__apexBuiltinKnowledge) return globalKnowledge.__apexBuiltinKnowledge;
  const articles = loadBuiltinArticles(BUILTIN_DIR, {
    strict: process.env.NODE_ENV !== "production",
  });
  const value: Loaded = {
    articles,
    bySlug: new Map(articles.map((a) => [a.slug, a])),
    // What search sends as its `jsonb` parameter (search.ts).
    json: JSON.stringify(
      articles.map((a) => ({
        article: a.slug,
        title: a.title,
        summary: a.summary,
        level: a.level,
        body: a.body,
        updated_at: a.loadedAt.toISOString(),
      }))
    ),
  };
  globalKnowledge.__apexBuiltinKnowledge = value;
  return value;
}

/** ApexBuild's articles, by title. */
export const builtinArticles = (): BuiltinArticle[] => loaded().articles;

/** The built-in article `slug`, if the app ships one. */
export const builtinArticle = (slug: string): BuiltinArticle | undefined =>
  loaded().bySlug.get(slug);

/** The built-in articles as search's `jsonb` parameter. */
export const builtinArticlesJson = (): string => loaded().json;
