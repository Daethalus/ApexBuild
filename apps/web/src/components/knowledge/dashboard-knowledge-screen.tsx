import { BookOpenIcon } from "lucide-react";
import Link from "@/lib/link";

import { Badge } from "@/components/ui/badge";
import type { PlatformOverview } from "@apex/protocol/director";
import type {
  DashboardKnowledgeListItem,
  DashboardKnowledgeResponse,
} from "@apex/protocol/knowledge";

import { AccountShell } from "../landing/account-shell";
import { plural, relativeTime } from "../landing/format";
import { ApexBadge } from "./shared";

/**
 * The account dashboard's Knowledge page (docs/knowledge-base.md §6.3): the
 * articles separated by who may search and read them. Director knowledge is
 * visible only to the account's director; manager / worker knowledge is what
 * every workspace manager and worker sees.
 */
export function DashboardKnowledgeScreen({
  initialOverview,
  knowledge,
}: {
  initialOverview: PlatformOverview;
  knowledge: DashboardKnowledgeResponse;
}) {
  return (
    <AccountShell overview={initialOverview} title="Knowledge">
      <div className="mx-auto w-full max-w-5xl space-y-10 px-4 py-6 sm:px-6 lg:px-8">
        <p className="max-w-3xl text-muted-foreground text-sm">
          What your agents can search and read, separated by who sees what. Your director reads
          both groups; workspace managers and workers read only the manager / worker group of
          their workspace. Edit a workspace&apos;s articles from that workspace&apos;s Knowledge
          page.
        </p>

        <KnowledgeSection
          articles={knowledge.director}
          description="Only your director can search and read these. Workspace managers and workers never see them."
          id="director-knowledge"
          title="Director knowledge"
        />
        <KnowledgeSection
          articles={knowledge.workspace}
          description="Every manager and worker of a workspace can search and read these, together with your director."
          id="manager-worker-knowledge"
          title="Manager / worker knowledge"
        />
      </div>
    </AccountShell>
  );
}

function KnowledgeSection({
  id,
  title,
  description,
  articles,
}: {
  id: string;
  title: string;
  description: string;
  articles: DashboardKnowledgeListItem[];
}) {
  return (
    <section aria-labelledby={id} className="scroll-mt-20" id={id}>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="flex items-center gap-2 font-semibold text-lg tracking-tight" id={id}>
            {title}
            <span className="font-normal text-muted-foreground text-xs tabular-nums">
              {plural(articles.length, "article")}
            </span>
          </h2>
          <p className="text-muted-foreground text-sm">{description}</p>
        </div>
      </div>
      {articles.length === 0 ? (
        <div className="rounded-xl border border-dashed px-5 py-8 text-center text-muted-foreground text-sm">
          No articles here yet.
        </div>
      ) : (
        <ul className="divide-y overflow-hidden rounded-xl border bg-card">
          {articles.map((article) => (
            <KnowledgeRow
              article={article}
              key={`${article.workspace?.id ?? "apex"}:${article.slug}`}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function KnowledgeRow({ article }: { article: DashboardKnowledgeListItem }) {
  // Workspace articles open in their workspace's Knowledge page (where an
  // admin can edit them); ApexBuild's own open in the dashboard reader.
  const href = article.workspace
    ? `/${encodeURIComponent(article.workspace.slug)}/knowledge/${encodeURIComponent(article.slug)}`
    : `/knowledge/${encodeURIComponent(article.slug)}`;

  return (
    <li>
      <Link
        className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/50"
        href={href}
      >
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <BookOpenIcon className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium text-sm">{article.title}</span>
            {article.source === "apex" ? (
              <ApexBadge />
            ) : (
              article.workspace && <Badge variant="outline">{article.workspace.name}</Badge>
            )}
          </span>
          {article.summary && (
            <span className="mt-0.5 block line-clamp-2 text-muted-foreground text-xs">
              {article.summary}
            </span>
          )}
          <span className="mt-1 block text-muted-foreground text-xs">
            {article.source === "apex" ? (
              <>
                ApexBuild reference <span className="font-mono">{article.slug}</span>
              </>
            ) : (
              <>
                {article.workspace ? `${article.workspace.name} · ` : ""}
                updated {relativeTime(article.updatedAt)}
                {article.updatedBy ? ` by ${article.updatedBy}` : ""}
              </>
            )}
          </span>
        </span>
      </Link>
    </li>
  );
}
