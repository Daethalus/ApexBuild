import { BookOpenIcon, PlusIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import Link from "@/lib/link";
import { useEffect, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { knowledgeApi } from "@/lib/knowledge/client";
import { workspaceHref } from "@/lib/workspaces/links";
import { isWorkspaceAdmin } from "@/lib/workspaces/types";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import {
  KNOWLEDGE_LIMITS,
  knowledgeQueryWords,
  type KnowledgeListItem,
  type KnowledgeListResponse,
  type KnowledgeSearchResponse,
  type KnowledgeSearchResult,
} from "@apex/protocol/knowledge";

import { PageHeader } from "../page-header";
import { fullDate, messageOf, timeAgo } from "../tasks/task-meta";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import { ApexBadge, DirectorBadge } from "./shared";

/** Wait this long after the last keystroke before searching. */
const SEARCH_DELAY_MS = 250;

/**
 * The Knowledge page (docs/knowledge-base.md §6.2): the workspace's articles
 * and ApexBuild's, and a search box that runs the same search agents do.
 */
export function KnowledgeScreen() {
  const workspace = useWorkspaceSlug();
  const { role } = useWorkspaces();
  // Workspace admins manage director-level articles; members never see them.
  const canSeeDirector = role !== null && isWorkspaceAdmin(role);
  const visible = <T extends { level: "workspace" | "director" },>(articles: T[]) =>
    canSeeDirector ? articles : articles.filter((article) => article.level !== "director");
  const [list, setList] = useState<KnowledgeListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<{ query: string; response: KnowledgeSearchResponse } | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Runs again whenever the page is shown, so articles written elsewhere show up.
  useEffect(() => {
    let cancelled = false;
    knowledgeApi.list(workspace).then(
      (response) => {
        if (cancelled) return;
        setList(response);
        setError(null);
      },
      (err) => {
        if (!cancelled) setError(messageOf(err, "Couldn't load the knowledge base"));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [reloadKey, workspace]);

  const trimmed = query.trim();
  const searchable = knowledgeQueryWords(trimmed).length > 0;
  useEffect(() => {
    if (!searchable) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      knowledgeApi.search(workspace, trimmed, KNOWLEDGE_LIMITS.searchLimit).then(
        (response) => {
          if (cancelled) return;
          setSearch({ query: trimmed, response });
          setSearchError(null);
        },
        (err) => {
          if (!cancelled) setSearchError(messageOf(err, "Couldn't search"));
        }
      );
    }, SEARCH_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchable, trimmed, workspace]);

  const searching = trimmed.length > 0;

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="Knowledge">
        <Link className={buttonVariants({ size: "sm" })} href={workspaceHref(workspace, "/knowledge/new")}>
          <PlusIcon />
          New article
        </Link>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl space-y-6 px-4 py-6">
          <p className="max-w-2xl text-muted-foreground text-sm">
            Articles every agent of this workspace can search and read: ApexBuild&apos;s own, on how
            its features work, and the ones members write on your conventions and how-tos. Members
            write them here; a manager can also add, change or delete one from a chat, only after you
            confirm it.
          </p>

          <div className="relative max-w-xl">
            <SearchIcon className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2.5 size-4 text-muted-foreground" />
            <Input
              aria-label="Search the knowledge base"
              className="pl-8"
              maxLength={KNOWLEDGE_LIMITS.query}
              onChange={(e) => setQuery(e.currentTarget.value)}
              placeholder="Search, as agents do: a few words, e.g. release steps"
              type="search"
              value={query}
            />
          </div>

          {error && (
            <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <span className="text-destructive">{error}</span>
              <Button
                className="ml-auto"
                onClick={() => {
                  setError(null);
                  setReloadKey((k) => k + 1);
                }}
                size="sm"
                variant="outline"
              >
                <RefreshCwIcon />
                Retry
              </Button>
            </div>
          )}

          {searching ? (
            <SearchResults
              error={searchError}
              hint={searchable ? null : "Type a word of two letters or more."}
              results={
                search?.query === trimmed
                  ? { ...search.response, results: visible(search.response.results) }
                  : null
              }
            />
          ) : (
            <>
              {!list && !error && <p className="text-muted-foreground text-sm">Loading articles…</p>}
              {list && (
                <>
                  <section className="space-y-2">
                    <h2 className="font-medium text-sm">This workspace</h2>
                    {visible(list.workspace).length ? (
                      <ArticleList articles={visible(list.workspace)} />
                    ) : (
                      <EmptyWorkspace />
                    )}
                  </section>
                  {visible(list.apex).length > 0 && (
                    <section className="space-y-2">
                      <h2 className="font-medium text-sm">ApexBuild</h2>
                      <ArticleList articles={visible(list.apex)} />
                    </section>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </main>
  );
}

function SearchResults({
  results,
  hint,
  error,
}: {
  results: KnowledgeSearchResponse | null;
  hint: string | null;
  error: string | null;
}) {
  if (hint) return <p className="text-muted-foreground text-sm">{hint}</p>;
  if (error) return <p className="text-destructive text-sm">{error}</p>;
  if (!results) return <p className="text-muted-foreground text-sm">Searching…</p>;
  if (!results.results.length) {
    return <p className="text-muted-foreground text-sm">No article matches. Agents would find none either.</p>;
  }
  return (
    <section className="space-y-2">
      <h2 className="font-medium text-sm">
        Results, in the order agents get them{results.more ? " (more matched)" : ""}
      </h2>
      <ArticleList articles={results.results} />
    </section>
  );
}

function ArticleList({ articles }: { articles: (KnowledgeListItem | KnowledgeSearchResult)[] }) {
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {articles.map((article) => (
        <ArticleRow article={article} key={article.slug} />
      ))}
    </ul>
  );
}

function ArticleRow({ article }: { article: KnowledgeListItem | KnowledgeSearchResult }) {
  const workspace = useWorkspaceSlug();
  const excerpt = "excerpt" in article ? article.excerpt : "";
  return (
    <li className="relative flex items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/40">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <BookOpenIcon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <Link
            className="block truncate font-medium text-sm outline-none after:absolute after:inset-0"
            href={workspaceHref(workspace, `/knowledge/${encodeURIComponent(article.slug)}`)}
          >
            {article.title}
          </Link>
          {article.source === "apex" && <ApexBadge />}
          {article.level === "director" && <DirectorBadge />}
        </div>
        {article.summary && <p className="truncate text-muted-foreground text-xs">{article.summary}</p>}
        {excerpt && <p className="mt-1 line-clamp-2 text-muted-foreground/80 text-xs">{excerpt}</p>}
      </div>
      <div className="shrink-0 text-right text-muted-foreground text-xs">
        {article.source === "workspace" ? (
          <time dateTime={article.updatedAt} title={`Updated ${fullDate(article.updatedAt)}`}>
            {timeAgo(article.updatedAt)}
            {article.updatedBy ? ` · ${article.updatedBy}` : ""}
          </time>
        ) : (
          <span className="font-mono">{article.slug}</span>
        )}
      </div>
    </li>
  );
}

function EmptyWorkspace() {
  const workspace = useWorkspaceSlug();
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed p-8 text-center">
      <div className="flex size-12 items-center justify-center rounded-xl border bg-muted/50 text-muted-foreground">
        <BookOpenIcon className="size-6" />
      </div>
      <h3 className="font-semibold text-lg">No articles yet</h3>
      <p className="max-w-sm text-muted-foreground text-sm">
        Write down what agents keep asking or guessing: how you release, how a service deploys, the
        conventions of your repositories. Every agent of the workspace sees the titles and can read
        the articles.
      </p>
      <Link
        className={buttonVariants({ size: "sm", variant: "outline" })}
        href={workspaceHref(workspace, "/knowledge/new")}
      >
        <PlusIcon />
        New article
      </Link>
    </div>
  );
}
