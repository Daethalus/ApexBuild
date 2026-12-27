// The knowledge base (docs/knowledge-base.md §11): the built-in loader, search
// and the store against the test database, the two platform tools' handlers,
// and the environment section, both as text and in a real run assignment. No
// server is needed:
//
//   npm run db:test -w app
//   npm run test:knowledge -w app
//
// Needs `tsx` (the modules use the app's `@/` imports). The database parts are
// skipped when the test database can't be reached. Every row created here is
// removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const builtin = await import("../src/server/knowledge/builtin.ts");
const environment = await import("../src/server/agent-environment.ts");
const registry = await import("../src/server/platform-tools/registry.ts");
const { KNOWLEDGE_LIMITS, knowledgeQueryWords } = await import("@apex/protocol/knowledge");

/** @type {typeof import("../src/server/knowledge/store.ts")} */
let store;
/** @type {typeof import("../src/server/knowledge/search.ts")} */
let search;
/** @type {typeof import("../src/server/platform-tools/knowledge.ts")} */
let tools;
/** @type {typeof import("../src/server/platform-tools/types.ts")} */
let toolTypes;
/** @type {typeof import("../src/server/runs.ts")} */
let runs;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;

const workspaceIds = [];
const userIds = [];
/** Workspace A has the articles under test; B is another workspace with its own. */
let a;
let b;
let userId;

async function workspace(name) {
  const [row] = await sql`
    insert into workspaces (name, slug)
    values (${name}, ${`kb-${randomUUID().slice(0, 8)}`})
    returning id, slug`;
  workspaceIds.push(row.id);
  return row;
}

before(async () => {
  store = await import("../src/server/knowledge/store.ts");
  search = await import("../src/server/knowledge/search.ts");
  tools = await import("../src/server/platform-tools/knowledge.ts");
  toolTypes = await import("../src/server/platform-tools/types.ts");
  runs = await import("../src/server/runs.ts");
  dbModule = await import("../src/server/db/index.ts");
  const [user] = await sql`
    insert into users (email, name) values (${`kb-${randomUUID()}@example.com`}, 'Ada Lovelace')
    returning id`;
  userId = user.id;
  userIds.push(userId);
  a = await workspace("Knowledge A");
  b = await workspace("Knowledge B");
});

const create = (ws, title, body = "", summary = "", level = "workspace") =>
  store.createKnowledgeArticle(ws.id, userId, { title, summary, body, level });

/** Search as a workspace viewer by default; `{ level: "director" }` sees both. */
const find = (ws, query, options = {}) =>
  search.searchKnowledge(dbModule.db(), ws.id, query, { level: "workspace", ...options });

const slugs = (found) => found.results.map((r) => r.slug);

/** The status of the KnowledgeError `fn` rejects with. */
async function status(fn) {
  try {
    await fn();
  } catch (err) {
    assert.equal(err.name, "KnowledgeError", String(err));
    return err.status;
  }
  assert.fail("expected a KnowledgeError");
}

// ---------------------------------------------------------------------------
// Built-in articles
// ---------------------------------------------------------------------------

test("every built-in article parses, is named by its slug and keeps the limits", () => {
  const articles = builtin.loadBuiltinArticles(builtin.BUILTIN_DIR, { strict: true });
  assert.ok(articles.some((article) => article.slug === "apex-deploy"));
  for (const article of articles) {
    assert.ok(article.slug.startsWith("apex-"), article.slug);
    assert.ok(article.title && article.title.length <= KNOWLEDGE_LIMITS.title, article.slug);
    assert.ok(!/\n/.test(article.title) && !/\n/.test(article.summary), article.slug);
    assert.ok(article.summary.length <= KNOWLEDGE_LIMITS.summary, article.slug);
    assert.ok(article.body.length <= KNOWLEDGE_LIMITS.body, article.slug);
    assert.ok(!article.body.startsWith("---"), "the front matter is not part of the body");
  }
});

test("the built-in articles together stay under the search parameter's cap", () => {
  const json = builtin.builtinArticlesJson();
  assert.ok(Buffer.byteLength(json) < builtin.MAX_BUILTIN_BYTES, `${Buffer.byteLength(json)} bytes`);
});

test("the merges article names every merge tool, so the queue's tools are known", () => {
  const article = builtin.builtinArticle("apex-merges");
  assert.ok(article, "app/knowledge/apex-merges.md ships with the app");
  const registryTools = registry.toolSpecsFor("manager").map((tool) => tool.name);
  for (const name of ["list_merges", "claim_merge", "finish_merge", "release_merge"]) {
    assert.ok(registryTools.includes(name), `${name} is a platform tool`);
    assert.match(article.body, new RegExp(name), `apex-merges names ${name}`);
  }
  assert.match(article.body, /default branch/, "it says never to push one");
});

test("the mcp article names every deployed MCP tool and the deploy setting", () => {
  const article = builtin.builtinArticle("apex-mcp");
  assert.ok(article, "app/knowledge/apex-mcp.md ships with the app");
  assert.equal(article.level, "workspace", "every workspace agent reads it");
  for (const role of ["manager", "worker"]) {
    const registryTools = registry.toolSpecsFor(role).map((tool) => tool.name);
    for (const name of ["list_deployed_mcp_servers", "list_deployed_mcp_tools", "call_deployed_mcp_tool"]) {
      assert.ok(registryTools.includes(name), `${name} is a platform tool for a ${role}`);
      assert.match(article.body, new RegExp(name), `apex-mcp names ${name}`);
    }
  }
  assert.match(article.body, /^mcp: \/mcp$/m, "it shows the deploy setting");
  assert.match(builtin.builtinArticle("apex-deploy").body, /apex-mcp/, "the deploy article points to it");
});

test("the agents article names the delegation tools and the description limit", async () => {
  const article = builtin.builtinArticle("apex-agents");
  assert.ok(article, "app/knowledge/apex-agents.md ships with the app");
  assert.equal(article.level, "director", "operator material, not workspace material");
  const registryTools = registry.toolSpecsFor("manager").map((tool) => tool.name);
  for (const name of ["list_agents", "spawn_subagents"]) {
    assert.ok(registryTools.includes(name), `${name} is a platform tool`);
    assert.match(article.body, new RegExp(name), `apex-agents names ${name}`);
  }
  const { AGENT_LIMITS } = await import("@apex/protocol/agents");
  assert.match(article.body, new RegExp(`${AGENT_LIMITS.description} characters`), "the description limit is current");
});

test("a bad built-in file fails in development and tests, and is skipped in production", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-knowledge-"));
  try {
    const good = "---\ntitle: Good\nsummary: Fine.\n---\n\n# Good\n\nBody.\n";
    await writeFile(path.join(dir, "apex-good.md"), good);
    await writeFile(path.join(dir, "apex-bad.md"), "# No front matter\n");
    assert.throws(
      () => builtin.loadBuiltinArticles(dir, { strict: true }),
      /app\/knowledge\/apex-bad\.md: the file must start with a "---" front matter line/
    );
    const logged = [];
    const loaded = builtin.loadBuiltinArticles(dir, { strict: false, log: (m) => logged.push(m) });
    assert.deepEqual(loaded.map((article) => article.slug), ["apex-good"]);
    assert.match(logged.join("\n"), /apex-bad\.md/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const parse = (file, text) => () => builtin.parseBuiltinArticle(file, text);
  const front = (lines) => `---\n${lines}\n---\nBody\n`;
  assert.throws(parse("deploy.md", front("title: T\nsummary: S")), /must start with "apex-"/);
  assert.throws(parse("apex-Bad.md", front("title: T\nsummary: S")), /isn't a slug/);
  assert.throws(parse("apex-x.md", front("title: T")), /no summary/);
  assert.throws(parse("apex-x.md", front("title: T\nsummary: S\nauthor: me")), /unknown front matter key "author"/);
  assert.throws(parse("apex-x.md", front(`title: ${"x".repeat(201)}\nsummary: S`)), /title is longer/);
  assert.throws(parse("apex-x.md", "---\ntitle: T\nsummary: S\n---\n"), /no body/);
  assert.throws(
    parse("apex-x.md", front("title: T\nsummary: S\nlevel: secret")),
    /level must be "workspace" or "director"/
  );
  assert.equal(
    builtin.parseBuiltinArticle("apex-x.md", front("title: T\nsummary: S\nlevel: director")).level,
    "director"
  );
  assert.equal(
    builtin.parseBuiltinArticle("apex-x.md", front("title: T\nsummary: S")).level,
    "workspace",
    "a front matter without level is workspace"
  );
  const ok = builtin.parseBuiltinArticle("apex-x.md", "\uFEFF---\r\ntitle:  Spaced  \r\nsummary: S\r\n---  \r\n\r\nBody\r\n");
  assert.equal(ok.title, "Spaced");
  assert.equal(ok.body, "Body");
});

// ---------------------------------------------------------------------------
// The environment section
// ---------------------------------------------------------------------------

test("the environment lists the built-in titles and up to 30 of the workspace's", () => {
  const workspace = Array.from({ length: 35 }, (_, i) => ({ slug: `article-${i}`, title: `Article ${i}` }));
  workspace[0].title = `Multi\nline   title ${"y".repeat(300)}`;
  const text = environment.knowledgeEnvironment({
    builtin: [{ slug: "apex-deploy", title: "Deploying a session's app (.apex/deploy.yaml)" }],
    workspace,
    workspaceTotal: 35,
    role: "manager",
  });
  assert.match(text, /^# Knowledge base\n/);
  assert.match(text, /search_knowledge finds articles by a few words; read_knowledge reads one in full/);
  assert.match(text, /when one conflicts with what the user asks now, follow the user/);
  assert.match(text, /create_knowledge_article.*only with the user's confirmation/);
  assert.match(text, /ApexBuild articles:\n- apex-deploy: Deploying a session's app \(\.apex\/deploy\.yaml\)/);
  assert.match(text, /This workspace's articles:\n- article-0: Multi line title y+\n/);
  const first = /- article-0: (.*)\n/.exec(text)[1];
  assert.equal(first.length, 200, "titles are cut to 200 characters");
  assert.match(text, /- article-29: Article 29\n\(5 more: search_knowledge finds them\.\)$/);
  assert.ok(!text.includes("article-30"));

  const none = environment.knowledgeEnvironment({
    builtin: [{ slug: "apex-deploy", title: "Deploying" }],
    workspace: [],
    workspaceTotal: 0,
    role: "worker",
  });
  assert.ok(!none.includes("This workspace's articles"), "no workspace block without articles");
  assert.ok(!none.includes("create_knowledge_article"), "workers don't get the write guidance");
  assert.match(none, /not your assignment: when one conflicts with what your manager asks, follow your manager/);
});

test("a run with the knowledge tools gets the section; a workflow node doesn't", async (t) => {
  const ws = await workspace("Knowledge environment");
  await create(ws, "Release checklist", "Tag, then deploy.");
  await create(ws, "Operator notes", "For the director only.", "", "director");

  async function assignment(role, toolSpecs) {
    // One active run per session: each assignment gets its own.
    const [session] = await sql`
      insert into sessions (workspace_id, title) values (${ws.id}, 'Environment') returning id`;
    const id = `run-${randomUUID()}`;
    const token = randomBytes(32).toString("base64url");
    const stored = {
      runId: id,
      sessionId: session.id,
      role,
      agent: { id: randomUUID(), name: "Knowledge test" },
      runtimes: [],
      environment: "# Environment\n\nBase text.",
      tools: toolSpecs,
      history: [],
      prompt: "Hello",
    };
    await sql`
      insert into runs (id, session_id, status, assignment, lease_expires_at, token_hash)
      values (${id}, ${session.id}, 'running', ${sql.json(stored)},
        now() + (60 * 1000), ${createHash("sha256").update(token).digest("hex")})`;
    const result = await runs.getAssignment(id, token);
    assert.equal(result.status, "ok");
    return result.value.environment;
  }

  const manager = await assignment("manager", registry.toolSpecsFor("manager"));
  assert.match(manager, /# Knowledge base/);
  assert.match(manager, /- apex-deploy: /);
  assert.match(manager, /This workspace's articles:\n- release-checklist: Release checklist/);
  assert.match(manager, /follow the user/);
  assert.ok(!manager.includes("apex-agents"), "a manager's environment never lists a director article");
  assert.ok(!manager.includes("operator-notes"), "nor a director-level workspace article");

  const worker = await assignment("worker", registry.toolSpecsFor("worker"));
  assert.match(worker, /# Knowledge base/);
  assert.match(worker, /follow your manager/);
  assert.ok(!worker.includes("apex-agents"));
  assert.ok(!worker.includes("operator-notes"));

  // A director sees both levels: the director built-in and the workspace article.
  const director = await assignment("director", registry.toolSpecsFor("manager"));
  assert.match(director, /# Knowledge base/);
  assert.match(director, /- apex-agents: Creating agents/);
  assert.match(director, /- operator-notes: Operator notes/);
  assert.match(director, /- release-checklist: Release checklist/);

  // A workflow node runs with no platform tools (workflow-runs.ts).
  const node = await assignment("manager", []);
  assert.ok(!node.includes("# Knowledge base"), node);
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

test("slugs come from the title, get -2 on a clash, and never take a reserved name", async (t) => {
  const ws = await workspace("Knowledge slugs");
  assert.equal((await create(ws, "Release checklist")).slug, "release-checklist");
  assert.equal((await create(ws, "Release  checklist!")).slug, "release-checklist-2");
  assert.equal((await create(ws, "release checklist")).slug, "release-checklist-3");
  assert.equal((await create(ws, "Apex tips")).slug, "workspace-apex-tips");
  assert.equal((await create(ws, "APEX")).slug, "workspace-apex");
  assert.equal((await create(ws, "New")).slug, "new-2", "/knowledge/new is the editor's page");
  assert.equal((await create(ws, "Configuração rápida")).slug, "configuracao-rapida");
  assert.equal((await create(ws, "日本語のタイトル")).slug, "article");
  const long = await create(ws, "word ".repeat(40));
  assert.ok(long.slug.length <= 80 && !long.slug.endsWith("-"), long.slug);
  const longAgain = await create(ws, "word ".repeat(40));
  assert.ok(longAgain.slug.length <= 80 && longAgain.slug.endsWith("-2"), longAgain.slug);
  assert.equal(store.slugFromTitle("  --Hello, World--  "), "hello-world");
});

test("articles are written by members, within the limits, and versioned", async (t) => {
  const ws = await workspace("Knowledge store");
  const created = await store.createKnowledgeArticle(ws.id, userId, {
    title: "  Code \n style ",
    summary: "How we\nwrite code.",
    body: "  Use **tabs**.\n",
  });
  assert.equal(created.title, "Code style");
  assert.equal(created.summary, "How we write code.");
  assert.equal(created.body, "Use **tabs**.");
  assert.equal(created.source, "workspace");
  assert.equal(created.updatedBy, "Ada Lovelace");

  assert.equal(await status(() => store.createKnowledgeArticle(ws.id, userId, { title: " " })), 400);
  assert.equal(await status(() => store.createKnowledgeArticle(ws.id, userId, { title: "x".repeat(201) })), 400);
  assert.equal(
    await status(() => store.createKnowledgeArticle(ws.id, userId, { title: "T", summary: "s".repeat(301) })),
    400
  );
  assert.equal(
    await status(() => store.createKnowledgeArticle(ws.id, userId, { title: "T", body: "b".repeat(50_001) })),
    400
  );
  assert.equal(await status(() => store.createKnowledgeArticle(ws.id, userId, { title: 3 })), 400);

  // An edit names the version it started from.
  assert.equal(await status(() => store.updateKnowledgeArticle(ws.id, userId, created.slug, { body: "x" })), 400);
  const edited = await store.updateKnowledgeArticle(ws.id, userId, created.slug, {
    body: "Use spaces.",
    updatedAt: created.updatedAt,
  });
  assert.equal(edited.body, "Use spaces.");
  assert.ok(Date.parse(edited.updatedAt) > Date.parse(created.updatedAt));
  // The first version is stale now: the second edit is refused, with the article as it is.
  let conflict;
  try {
    await store.updateKnowledgeArticle(ws.id, userId, created.slug, { body: "Mine", updatedAt: created.updatedAt });
  } catch (err) {
    conflict = err;
  }
  assert.equal(conflict?.status, 409);
  assert.equal(conflict.article.body, "Use spaces.");
  assert.match(conflict.message, /changed by Ada Lovelace since you loaded it/);
  // Nothing to change: the version stays.
  const same = await store.updateKnowledgeArticle(ws.id, userId, created.slug, {
    title: "Code style",
    updatedAt: edited.updatedAt,
  });
  assert.equal(same.updatedAt, edited.updatedAt);

  assert.equal(await store.updateKnowledgeArticle(ws.id, userId, "nope", { body: "x", updatedAt: edited.updatedAt }), null);
  assert.equal(
    await status(() => store.updateKnowledgeArticle(ws.id, userId, "apex-deploy", { body: "x", updatedAt: edited.updatedAt })),
    403
  );
  assert.equal(await status(() => store.deleteKnowledgeArticle(ws.id, "apex-deploy")), 403);

  // Built-ins read like the workspace's.
  const deploy = await store.getKnowledgeArticle(ws.id, "apex-deploy", "workspace");
  assert.equal(deploy.source, "apex");
  assert.equal(deploy.updatedBy, null);
  assert.match(deploy.body, /version: 1/);
  assert.equal(await store.getKnowledgeArticle(ws.id, "apex-nope", "workspace"), null);

  const listed = await store.listKnowledge(ws.id, "workspace");
  assert.deepEqual(listed.workspace.map((item) => item.slug), ["code-style"]);
  assert.ok(!("body" in listed.workspace[0]));
  assert.ok(listed.apex.some((item) => item.slug === "apex-deploy"));

  assert.equal(await store.deleteKnowledgeArticle(ws.id, created.slug), true);
  assert.equal(await store.deleteKnowledgeArticle(ws.id, created.slug), false);
  assert.equal(await store.getKnowledgeArticle(ws.id, created.slug, "workspace"), null);
});

test("store: levels filter lists and reads, default workspace, and persist on write", async (t) => {
  const ws = await workspace("Knowledge store levels");
  const workspaceLevel = await create(ws, "Member notes", "Everyone can read this.");
  const directorLevel = await create(ws, "Director notes", "Only the director can read this.", "", "director");
  assert.equal(workspaceLevel.level, "workspace", "the default level is workspace");
  assert.equal(directorLevel.level, "director");

  // A workspace viewer can't read a director-level article, built-in or row.
  assert.equal(await store.getKnowledgeArticle(ws.id, directorLevel.slug, "workspace"), null);
  assert.equal(await store.getKnowledgeArticle(ws.id, "apex-agents", "workspace"), null);
  // A director sees both levels.
  const read = await store.getKnowledgeArticle(ws.id, directorLevel.slug, "director");
  assert.equal(read.level, "director");
  assert.ok(await store.getKnowledgeArticle(ws.id, "apex-agents", "director"));

  // The list hides director-level items from a workspace viewer.
  const listedForWorkspace = await store.listKnowledge(ws.id, "workspace");
  assert.deepEqual(listedForWorkspace.workspace.map((item) => item.slug), [workspaceLevel.slug]);
  assert.ok(!listedForWorkspace.apex.some((item) => item.slug === "apex-agents"));
  assert.ok(listedForWorkspace.apex.some((item) => item.slug === "apex-deploy"));
  const listedForDirector = await store.listKnowledge(ws.id, "director");
  assert.deepEqual(
    listedForDirector.workspace.map((item) => item.slug).sort(),
    [workspaceLevel.slug, directorLevel.slug].sort()
  );
  assert.ok(listedForDirector.apex.some((item) => item.slug === "apex-agents"));
  assert.ok(store.listBuiltinArticles("workspace").every((item) => item.level === "workspace"));
  assert.ok(store.listBuiltinArticles("director").some((item) => item.level === "director"));

  // A write validates its level and persists it; an edit can change it.
  assert.equal(
    await status(() => store.createKnowledgeArticle(ws.id, userId, { title: "Bad level", level: "secret" })),
    400
  );
  const promoted = await store.updateKnowledgeArticle(ws.id, userId, workspaceLevel.slug, {
    level: "director",
    updatedAt: workspaceLevel.updatedAt,
  });
  assert.equal(promoted.level, "director");
  assert.equal(await store.getKnowledgeArticle(ws.id, workspaceLevel.slug, "workspace"), null);
});

test("a workspace can have at most 1 000 articles", async (t) => {
  const ws = await workspace("Knowledge cap");
  await sql`
    insert into knowledge_articles (workspace_id, slug, title)
    select ${ws.id}, 'bulk-' || n, 'Bulk ' || n from generate_series(1, 1000) as n`;
  const refused = await status(() => create(ws, "One too many"));
  assert.equal(refused, 400);
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

test("search: query words, prefixes, and the stored vector matches the built-ins'", async (t) => {
  assert.deepEqual(knowledgeQueryWords("Deploy deploy.YAML a & | ! : ( ) 'x'"), ["deploy", "yaml"]);
  assert.deepEqual(knowledgeQueryWords("one two three four five six seven eight nine").length, 8);

  // The motivating case: "deploy yaml" must find the deploy article first,
  // though the parser alone would keep ".apex/deploy.yaml" as one token.
  const deploy = await find(a, "deploy yaml");
  assert.equal(deploy.results[0].slug, "apex-deploy");
  assert.equal(deploy.results[0].source, "apex");
  assert.equal((await find(a, "yaml")).results[0]?.slug, "apex-deploy");
  assert.equal((await find(a, "deplo")).results[0]?.slug, "apex-deploy", "prefixes match");
  assert.ok(slugs(await find(a, "package json")).includes("apex-deploy"));
  // The merge queue's article answers to the words agents would use for it.
  assert.equal((await find(a, "merge queue")).results[0]?.slug, "apex-merges");
  assert.ok(slugs(await find(a, "merge conflicts")).includes("apex-merges"));

  // The generated column and the per-query expression of the built-ins agree.
  const article = await create(a, "Vector check", "Served at https://x.example.com/a.b and .apex/deploy.yaml", "One: two.");
  const { sql: q } = await import("drizzle-orm");
  const [vectors] = await dbModule.db().execute(q`
    select k.search as stored,
      (${search.knowledgeVector(q`k.title`, q`k.summary`, q`k.body`)}) as computed
    from knowledge_articles k where k.workspace_id = ${a.id} and k.slug = ${article.slug}`);
  assert.equal(vectors.stored, vectors.computed);
  assert.match(vectors.stored, /'yaml'/);
  assert.match(vectors.stored, /'example'/);
});

test("search: all words before any, title before summary before body, then the newest", async (t) => {
  const ws = await workspace("Knowledge ranking");
  const body = await create(ws, "Linting", "check check check check check check check check check check");
  const summary = await create(ws, "Reviews", "Nothing here.", "We check every pull request.");
  const title = await create(ws, "Release checklist", "Tag it.");
  const ranked = slugs(await find(ws, "check"));
  assert.deepEqual(ranked.slice(0, 3), [title.slug, summary.slug, body.slug]);

  const both = await create(ws, "Staging", "Release to staging first.");
  const one = await create(ws, "Release notes", "Write them.");
  const order = slugs(await find(ws, "release staging"));
  assert.equal(order[0], both.slug, "an article with every word comes first");
  assert.ok(order.indexOf(one.slug) > order.indexOf(both.slug));

  // Equal matches: the most recently updated first.
  const older = await create(ws, "Zebra one", "");
  const newer = await create(ws, "Zebra two", "");
  assert.deepEqual(slugs(await find(ws, "zebra")).slice(0, 2), [newer.slug, older.slug]);
  await store.updateKnowledgeArticle(ws.id, userId, older.slug, { body: "x", updatedAt: older.updatedAt });
  assert.deepEqual(slugs(await find(ws, "zebra")).slice(0, 2), [older.slug, newer.slug]);
});

test("search: built-in and workspace articles rank together, with limit and more", async (t) => {
  const ws = await workspace("Knowledge together");
  const ours = await create(ws, "How we deploy the API", "Run the deploy script.");
  const found = await find(ws, "deploy");
  assert.deepEqual(new Set(found.results.map((r) => r.source)), new Set(["apex", "workspace"]));
  const mine = found.results.find((r) => r.slug === ours.slug);
  assert.equal(mine.updatedBy, "Ada Lovelace");
  assert.match(mine.excerpt, /deploy script/);

  for (const n of [1, 2, 3]) await create(ws, `Quokka ${n}`);
  const two = await find(ws, "quokka", { limit: 2 });
  assert.equal(two.results.length, 2);
  assert.equal(two.more, true);
  const three = await find(ws, "quokka", { limit: 3 });
  assert.equal(three.results.length, 3);
  assert.equal(three.more, false);
  // A title-only match has no body excerpt.
  assert.equal(three.results[0].excerpt, "");
});

test("search: a workspace viewer never sees director-level articles, a director does", async (t) => {
  const ws = await workspace("Knowledge search levels");
  const directorLevel = await create(ws, "Playbook for operators", "Only the director reads this.", "", "director");

  const asWorkspace = await find(ws, "playbook");
  assert.ok(!slugs(asWorkspace).includes(directorLevel.slug));
  assert.ok(!slugs(asWorkspace).includes("apex-agents"), "the director-only built-in stays out");

  const asDirector = await find(ws, "playbook", { level: "director" });
  const hit = asDirector.results.find((result) => result.slug === directorLevel.slug);
  assert.ok(hit, "a director finds the article");
  assert.equal(hit.level, "director", "each result carries its level");

  // The built-ins follow the same filter.
  assert.ok(slugs(await find(ws, "creating agents", { level: "director" })).includes("apex-agents"));
  assert.ok(!slugs(await find(ws, "creating agents")).includes("apex-agents"));
  // Ranking is unchanged: workspace-level results still rank the same.
  const deploy = await find(ws, "deploy yaml");
  assert.equal(deploy.results[0].slug, "apex-deploy");
  assert.equal(deploy.results[0].level, "workspace");
});

test("search: no word is refused, operators are text, and other workspaces stay out", async (t) => {
  assert.equal(await status(() => find(a, "!")), 400);
  assert.equal(await status(() => find(a, "a & b")), 400);
  const plain = slugs(await find(a, "deploy"));
  for (const query of ["deploy & | ! : ( )", "deploy:*", "(deploy)", "!deploy", "'deploy'", "deploy <-> x\\"]) {
    const found = await find(a, query);
    assert.ok(found.results.length > 0, query);
    if (!query.includes("x")) assert.deepEqual(slugs(found), plain, query);
  }

  const secret = await create(b, "Wombat secret", "Only B's members may read this.");
  assert.ok(!slugs(await find(a, "wombat")).includes(secret.slug));
  assert.ok(slugs(await find(b, "wombat")).includes(secret.slug));
  assert.equal(await store.getKnowledgeArticle(a.id, secret.slug, "workspace"), null);
  assert.equal(await store.deleteKnowledgeArticle(a.id, secret.slug), false);
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

test("both roles have the two read-only knowledge tools", () => {
  for (const role of ["manager", "worker"]) {
    const names = registry.toolSpecsFor(role).map((spec) => spec.name);
    assert.ok(names.includes("search_knowledge") && names.includes("read_knowledge"), role);
    assert.ok(registry.toolFor("search_knowledge", role));
    assert.ok(registry.toolFor("read_knowledge", role));
  }
});

test("both roles have the four merge tools, with portable input schemas", () => {
  const merge = ["list_merges", "claim_merge", "finish_merge", "release_merge"];
  for (const role of ["manager", "worker"]) {
    const specs = registry.toolSpecsFor(role);
    for (const name of merge) {
      assert.ok(specs.some((spec) => spec.name === name), `${role} can call ${name}`);
      assert.ok(registry.toolFor(name, role), `${role} has a handler for ${name}`);
      const spec = specs.find((s) => s.name === name);
      assert.equal(spec.inputSchema.type, "object");
      assert.ok(!JSON.stringify(spec.inputSchema).includes('"$ref"'));
    }
  }
});

test("the tools' outputs, errors, and a whole 50 000-character article", async (t) => {
  const ws = await workspace("Knowledge tools");
  const ctx = { workspaceId: ws.id, workspaceSlug: ws.slug, role: "worker" };
  const db = dbModule.db();

  const searched = JSON.parse(await tools.knowledgeTools.searchKnowledge(ctx, { query: "deploy yaml" }, db));
  assert.equal(searched.more, false);
  assert.deepEqual(Object.keys(searched.results[0]).sort(), ["article", "excerpt", "source", "summary", "title", "updatedAt"]);
  assert.equal(searched.results[0].article, "apex-deploy");

  const empty = JSON.parse(await tools.knowledgeTools.searchKnowledge(ctx, { query: "xylophone" }, db));
  assert.deepEqual(empty.results, []);
  assert.equal(empty.more, false);
  assert.match(empty.note, /No article matches/);

  await assert.rejects(
    tools.knowledgeTools.searchKnowledge(ctx, { query: "?!" }, db),
    (err) => err instanceof toolTypes.ToolError && err.message === "The query needs at least one word."
  );
  await assert.rejects(
    tools.knowledgeTools.readKnowledge(ctx, { article: "nope" }, db),
    (err) => err instanceof toolTypes.ToolError && err.message === 'No article "nope". search_knowledge finds articles.'
  );

  const read = JSON.parse(await tools.knowledgeTools.readKnowledge(ctx, { article: " APEX-DEPLOY " }, db));
  assert.deepEqual(Object.keys(read).sort(), ["article", "body", "source", "summary", "title", "updatedAt", "updatedBy", "url"]);
  assert.equal(read.url, `/${ws.slug}/knowledge/apex-deploy`);
  assert.equal(read.updatedBy, null);

  const body = `${"Line with \"quotes\" and a\ttab.\n".repeat(1_700)}`.slice(0, 50_000);
  const long = await create(ws, "Long article", body);
  const text = await tools.knowledgeTools.readKnowledge(ctx, { article: long.slug }, db);
  assert.equal(JSON.parse(text).body, body);
  assert.equal(JSON.parse(text).updatedBy, "Ada Lovelace");
  const cap = registry.toolFor("read_knowledge", "worker").maxResultChars;
  assert.ok(text.length <= cap, `${text.length} characters fit the tool's ${cap}`);
});

test("a director with no workspace anchor sees ApexBuild's own articles", async (t) => {
  const db = dbModule.db();
  const ctx = { workspaceId: "", workspaceSlug: "", role: "director" };

  const searched = JSON.parse(
    await tools.knowledgeTools.searchKnowledge(ctx, { query: "deploy yaml" }, db)
  );
  assert.equal(searched.results[0].article, "apex-deploy");
  assert.equal(searched.results[0].source, "apex");

  const read = JSON.parse(
    await tools.knowledgeTools.readKnowledge(ctx, { article: "apex-deploy" }, db)
  );
  assert.equal(read.article, "apex-deploy");
  assert.equal("url" in read, false, "no workspace URL without an anchor");
});

test("the knowledge tools pass the caller's level: workspace agents can't read director articles", async (t) => {
  const ws = await workspace("Knowledge tool levels");
  const db = dbModule.db();
  const workspaceCtx = { workspaceId: ws.id, workspaceSlug: ws.slug, role: "worker" };
  const directorCtx = { ...workspaceCtx, role: "director" };

  const seenByWorkspace = JSON.parse(
    await tools.knowledgeTools.searchKnowledge(workspaceCtx, { query: "creating agents" }, db)
  );
  assert.ok(!seenByWorkspace.results.some((result) => result.article === "apex-agents"));
  await assert.rejects(
    tools.knowledgeTools.readKnowledge(workspaceCtx, { article: "apex-agents" }, db),
    (err) => err instanceof toolTypes.ToolError && /No article "apex-agents"/.test(err.message)
  );

  const seenByDirector = JSON.parse(
    await tools.knowledgeTools.searchKnowledge(directorCtx, { query: "creating agents" }, db)
  );
  assert.ok(seenByDirector.results.some((result) => result.article === "apex-agents"));
  const read = JSON.parse(
    await tools.knowledgeTools.readKnowledge(directorCtx, { article: "apex-agents" }, db)
  );
  assert.equal(read.article, "apex-agents");
  assert.match(read.body, /delegating work/);
});

// ---------------------------------------------------------------------------
// Manager writes with the user's confirmation
// ---------------------------------------------------------------------------

test("only managers have the knowledge write tools", () => {
  const names = ["create_knowledge_article", "update_knowledge_article", "delete_knowledge_article"];
  for (const name of names) {
    assert.ok(registry.toolSpecsFor("manager").some((spec) => spec.name === name), `manager has ${name}`);
    assert.ok(registry.toolFor(name, "manager"), `manager can call ${name}`);
    assert.equal(registry.toolFor(name, "worker"), undefined, `worker cannot call ${name}`);
    assert.equal(registry.toolFor(name, "director"), undefined, `director cannot call ${name}`);
    assert.ok(!registry.toolSpecsFor("worker").some((spec) => spec.name === name));
    assert.ok(!registry.toolSpecsFor("director").some((spec) => spec.name === name));
  }
});

/** A chat session of the workspace's user, for a manager run's context. */
async function managerSession(ws) {
  const [row] = await sql`
    insert into sessions (workspace_id, user_id, title, kind)
    values (${ws.id}, ${userId}, 'Knowledge write test', 'chat')
    returning id`;
  return row.id;
}

/** Add a message at the end of the session, for the confirmation check. */
async function say(sessionId, role, text, kind = null) {
  const [{ next }] = await sql`
    select coalesce(max(position), 0) + 10 as next from messages where session_id = ${sessionId}`;
  await sql`
    insert into messages (session_id, id, position, role, versions, kind)
    values (${sessionId}, ${`msg-${randomUUID()}`}, ${Number(next)}, ${role},
      ${sql.json([text])}, ${kind})`;
}

const managerCtx = (ws, sessionId) => ({
  run: { id: `run-${randomUUID()}` },
  sessionId,
  userId,
  workspaceId: ws.id,
  workspaceSlug: ws.slug,
  role: "manager",
});

const messageOf = async (promise) => {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof toolTypes.ToolError, `expected a ToolError, got ${err?.stack ?? err}`);
    return err.message;
  }
  assert.fail("expected a ToolError");
};

test("managers write workspace knowledge only after the user confirms the exact call", async (t) => {
  const ws = await workspace("Knowledge manager writes");
  const db = dbModule.db();
  const session = await managerSession(ws);
  const ctx = managerCtx(ws, session);
  const call = (tool, input) => tools.knowledgeTools[tool](ctx, input, db);
  const callIn = (otherCtx, tool, input) => tools.knowledgeTools[tool](otherCtx, input, db);

  // Creating: the first call changes nothing and answers with a code.
  await say(session, "user", "Add a release checklist to the knowledge base.");
  const createInput = {
    title: "Release checklist",
    summary: "Before every release.",
    body: "1. Tag.\n2. Deploy to staging.",
  };
  const asked = JSON.parse(await call("createKnowledgeArticle", createInput));
  assert.equal(asked.confirmationRequired, true);
  assert.match(asked.code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(asked.action, 'Create knowledge article "Release checklist"');
  assert.match(asked.reason, /every agent of this workspace can read/);
  assert.match(asked.details, /1\. Tag\./);
  assert.equal(asked.workspace, ws.slug);
  assert.match(asked.instructions, new RegExp(`confirm ${asked.code}`));
  assert.equal(await store.getKnowledgeArticle(ws.id, "release-checklist", "workspace"), null);
  // Asking again for the same request gives the same code.
  assert.equal(JSON.parse(await call("createKnowledgeArticle", createInput)).code, asked.code);

  const confirmedInput = { ...createInput, confirmation: asked.code };
  // The model can't confirm for the user: its own message isn't a user reply.
  await say(session, "assistant", `Reply "confirm ${asked.code}" to add it.`);
  assert.match(await messageOf(call("createKnowledgeArticle", confirmedInput)), /hasn't answered yet/);
  // Anything but the confirmation leaves it undone.
  await say(session, "user", `don't confirm ${asked.code}`);
  assert.match(await messageOf(call("createKnowledgeArticle", confirmedInput)), /doesn't confirm/);
  // A platform-written report isn't the user's confirmation either.
  await say(session, "user", `confirm ${asked.code}`, "subagent-report");
  assert.match(await messageOf(call("createKnowledgeArticle", confirmedInput)), /doesn't confirm/);
  await say(session, "user", `confirm ${asked.code.toLowerCase()}`);

  // The code is for the exact request and only in this session.
  assert.match(
    await messageOf(call("createKnowledgeArticle", { ...createInput, title: "Something else", confirmation: asked.code })),
    /is for another request/
  );
  const otherSession = await managerSession(ws);
  const otherCtx = managerCtx(ws, otherSession);
  assert.match(
    await messageOf(callIn(otherCtx, "createKnowledgeArticle", confirmedInput)),
    /No confirmation/
  );
  assert.equal(await store.getKnowledgeArticle(ws.id, "release-checklist", "workspace"), null);

  const created = JSON.parse(await call("createKnowledgeArticle", confirmedInput));
  assert.equal(created.article, "release-checklist");
  assert.equal(created.source, "workspace");
  assert.equal(created.title, "Release checklist");
  assert.equal(created.updatedBy, "Ada Lovelace");
  assert.equal(created.url, `/${ws.slug}/knowledge/release-checklist`);
  const stored = await store.getKnowledgeArticle(ws.id, created.article, "workspace");
  assert.match(stored.body, /Deploy to staging/);
  // The code works once.
  assert.match(await messageOf(call("createKnowledgeArticle", confirmedInput)), /already used/);

  // Director-level articles are invisible to a manager, and built-ins are read-only.
  const directorOnly = await store.createKnowledgeArticle(ws.id, userId, {
    title: "Director playbook",
    body: "Operators only.",
    level: "director",
  });
  for (const [tool, input] of [
    ["updateKnowledgeArticle", { article: directorOnly.slug, body: "Mine" }],
    ["deleteKnowledgeArticle", { article: directorOnly.slug }],
    ["updateKnowledgeArticle", { article: "apex-deploy", body: "Mine" }],
    ["deleteKnowledgeArticle", { article: "apex-deploy" }],
    ["deleteKnowledgeArticle", { article: "nope" }],
  ]) {
    assert.match(await messageOf(call(tool, input)), /No article|part of the app/);
  }
  // None of the refused calls asked for a confirmation.
  assert.equal(
    (await sql`select 1 from tool_confirmations where session_id = ${session}`).length,
    1
  );

  // Updating: the edit is shown to the user and only saved after confirmation.
  const current = await store.getKnowledgeArticle(ws.id, created.article, "workspace");
  const updateInput = {
    article: "release-checklist",
    body: "1. Tag.\n2. Deploy to production.",
    updatedAt: current.updatedAt,
  };
  const updateAsked = JSON.parse(await call("updateKnowledgeArticle", updateInput));
  assert.equal(updateAsked.confirmationRequired, true);
  assert.match(updateAsked.action, /Update knowledge article "Release checklist" \(release-checklist\)/);
  assert.match(updateAsked.details, /Deploy to production/);
  assert.equal((await store.getKnowledgeArticle(ws.id, "release-checklist", "workspace")).body, current.body);
  await say(session, "user", `confirm ${updateAsked.code}`);
  const updated = JSON.parse(
    await call("updateKnowledgeArticle", { ...updateInput, confirmation: updateAsked.code })
  );
  assert.equal(updated.article, "release-checklist");
  assert.ok(Date.parse(updated.updatedAt) > Date.parse(current.updatedAt));
  assert.match((await store.getKnowledgeArticle(ws.id, "release-checklist", "workspace")).body, /production/);

  // A stale version is refused before anything is asked.
  assert.match(
    await messageOf(
      call("updateKnowledgeArticle", {
        article: "release-checklist",
        body: "Stale version",
        updatedAt: current.updatedAt,
      })
    ),
    /changed since you loaded it/
  );
  // Without updatedAt, the current version is the one edited.
  const summaryInput = { article: "release-checklist", summary: "Ship checklist." };
  const summaryAsked = JSON.parse(await call("updateKnowledgeArticle", summaryInput));
  assert.equal(summaryAsked.confirmationRequired, true);
  await say(session, "user", `confirm ${summaryAsked.code}`);
  const summarized = JSON.parse(
    await call("updateKnowledgeArticle", { ...summaryInput, confirmation: summaryAsked.code })
  );
  assert.equal(summarized.summary, "Ship checklist.");

  // Deleting: permanent, and also confirmed first.
  const deleteInput = { article: "release-checklist" };
  const deleteAsked = JSON.parse(await call("deleteKnowledgeArticle", deleteInput));
  assert.equal(deleteAsked.confirmationRequired, true);
  assert.match(deleteAsked.action, /Delete knowledge article "Release checklist" \(release-checklist\)/);
  assert.match(deleteAsked.reason, /for good/);
  assert.ok(await store.getKnowledgeArticle(ws.id, "release-checklist", "workspace"));
  await say(session, "user", `confirm ${deleteAsked.code}`);
  const deleted = JSON.parse(
    await call("deleteKnowledgeArticle", { ...deleteInput, confirmation: deleteAsked.code })
  );
  assert.deepEqual(deleted, {
    article: "release-checklist",
    source: "workspace",
    title: "Release checklist",
    deleted: true,
  });
  assert.equal(await store.getKnowledgeArticle(ws.id, "release-checklist", "workspace"), null);
  assert.match(
    await messageOf(call("deleteKnowledgeArticle", deleteInput)),
    /No article/
  );
});

test("a knowledge confirmation fits the chat's 4,000 characters and expires", async (t) => {
  const ws = await workspace("Knowledge confirmation limits");
  const db = dbModule.db();
  const session = await managerSession(ws);
  const ctx = managerCtx(ws, session);
  const call = (tool, input) => tools.knowledgeTools[tool](ctx, input, db);

  // Control characters escape to six characters each in JSON: details are clipped.
  const askedText = await call("createKnowledgeArticle", {
    title: "Long one",
    body: "\u0001".repeat(1_000),
  });
  assert.ok(askedText.length < 4_000, `${askedText.length} characters`);
  const asked = JSON.parse(askedText);
  assert.equal(asked.confirmationRequired, true);
  assert.match(asked.details, /…$/);

  await say(session, "user", `confirm ${asked.code}`);
  await sql`
    update tool_confirmations set expires_at = now() - 60000
    where session_id = ${session}`;
  assert.match(
    await messageOf(call("createKnowledgeArticle", {
      title: "Long one",
      body: "\u0001".repeat(1_000),
      confirmation: asked.code,
    })),
    /expired/
  );
  assert.equal(await store.getKnowledgeArticle(ws.id, "long-one", "workspace"), null);
});
