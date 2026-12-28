import { ArrowLeftIcon } from "lucide-react";
import Link from "@/lib/link";

import { MessageResponse } from "@/components/ai-elements/message";
import { buttonVariants } from "@/components/ui/button";
import type { KnowledgeArticle } from "@apex/protocol/knowledge";

import { PageHeader } from "../page-header";
import { ApexBadge, DirectorBadge } from "./shared";

/**
 * One of ApexBuild's own articles, read from the account's pages
 * (`/knowledge/[slug]`). Workspace articles open inside their workspace's
 * Knowledge page instead, where the workspace's members can edit them.
 */
export function DashboardArticleScreen({ article }: { article: KnowledgeArticle }) {
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader tabTitle={article.title} title="Knowledge">
        <Link
          className={buttonVariants({ size: "sm", variant: "outline" })}
          href="/knowledge"
        >
          <ArrowLeftIcon />
          All knowledge
        </Link>
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
      <article className="mx-auto w-full max-w-3xl px-5 pt-8 pb-16 sm:px-10">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="font-semibold text-2xl leading-tight tracking-tight">{article.title}</h1>
          {article.source === "apex" && <ApexBadge />}
          {article.level === "director" && <DirectorBadge />}
        </div>
        {article.summary && <p className="mt-2 text-muted-foreground text-sm">{article.summary}</p>}
        <p className="mt-2 text-muted-foreground text-xs">
          <span className="font-mono">{article.slug}</span>
          {" · "}
          {article.source === "apex"
            ? "Part of ApexBuild: it changes with the app."
            : article.updatedBy
              ? `Updated by ${article.updatedBy}`
              : "Updated"}
        </p>
        <div className="mt-6 text-sm leading-relaxed">
          {article.body ? (
            <MessageResponse>{article.body}</MessageResponse>
          ) : (
            <p className="text-muted-foreground">This article has no body yet.</p>
          )}
        </div>
      </article>
      </div>
    </main>
  );
}
