// A workspace's slug is the first segment of its pages' addresses, so it may
// never be one the server or the web app uses for something else. This compares
// `RESERVED_SLUGS` with the real routes; a new area fails it until it is listed.
import "./helpers/env.ts";

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const { RESERVED_SLUGS, workspaceSlug } = await import("../src/server/workspaces-store.ts");
const { routes } = await import("../src/routes/index.ts");

const repo = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repo), "utf8");

/** The first segments of `paths`, without parameters, wildcards and the home page. */
const firstSegments = (paths: string[]) => [
  ...new Set(paths.map((path) => path.replace(/^\//, "").split("/")[0]).filter((name) => /^[a-z]/.test(name))),
];

/** The API's routes, and every other path the server answers, such as `"/assets/"`. */
function serverPaths(): string[] {
  const code = ["http/app.ts", "http/static.ts", "mcp.ts"].map((name) => read(`apps/server/src/${name}`)).join("\n");
  const found = [...code.matchAll(/["'`](\/[a-z][^"'`\s]*)["'`]/g)].map(([, path]) => path);
  return [...routes.map(([path]) => path), ...found];
}

/**
 * The outermost paths of the web app's route table: `path: "…"` and
 * `section("…")` inside no other one. Read by counting brackets, since the
 * server can't import the web app's code.
 */
function webPaths(): string[] {
  const table = read("apps/web/src/routes.tsx").split(/^export const routes\b.*= /m)[1];
  assert.ok(table, "apps/web/src/routes.tsx exports `routes`");
  const paths: string[] = [];
  let depth = 0;
  /** The depth of the path everything now read is nested in. */
  let inside = Infinity;
  const tokens = /\/\/.*|\/\*[^]*?\*\/|(\bpath:\s*|\bsection\(\s*)?(["'`])((?:\\.|(?!\2)[^\\])*)\2|[()[\]{}]/g;
  for (const [token, before, , text] of table.matchAll(tokens)) {
    if (/^[([{]$/.test(token) || before?.startsWith("section")) depth++;
    if (/^[)\]}]$/.test(token) && --depth < inside) inside = Infinity;
    if (before && depth < inside) {
      paths.push(text);
      inside = depth;
    }
  }
  return paths;
}

/** The addresses in the table of pages, docs/architecture.md 11.1. */
function documentedPaths(): string[] {
  const section = read("docs/architecture.md").split("### 11.1 ")[1].split("### 11.2 ")[0];
  const rows = section.split("\n").filter((line) => line.startsWith("| `/"));
  return rows.flatMap((row) => [...row.split("|")[1].matchAll(/`(\/[^`]*)`/g)].map(([, path]) => path));
}

for (const [what, paths, known] of [
  ["the server's routes", serverPaths(), ["api", "assets"]],
  ["the web app's pages", webPaths(), ["login", "oauth", "knowledge", "settings"]],
  ["the web app's files", readdirSync(new URL("apps/web/public", repo)), ["favicon.ico"]],
  ["the pages of the contract", documentedPaths(), ["sessions", "tasks", "knowledge", "settings"]],
] as const) {
  test(`no workspace can take an address of ${what}`, () => {
    const used = firstSegments([...paths]);
    // The search itself still finds what is certainly there.
    for (const name of known) assert.ok(used.includes(name), `${name} is one of ${used}`);
    assert.deepEqual(used.filter((name) => !RESERVED_SLUGS.includes(name)), []);
  });
}

test("a workspace named like a reserved segment gets another slug", () => {
  for (const name of RESERVED_SLUGS) assert.ok(!RESERVED_SLUGS.includes(workspaceSlug(name)), name);
  assert.equal(workspaceSlug("Sessions"), "sessions-workspace");
  assert.equal(workspaceSlug("Tasks!"), "tasks-workspace");
});
