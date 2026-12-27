import { ArrowLeftIcon } from "lucide-react";
import Link from "@/lib/link";

import { MessageResponse } from "@/components/ai-elements/message";
import { buttonVariants } from "@/components/ui/button";
import type { KnowledgeArticle } from "@apex/protocol/knowledge";
import type { PlatformOverview } from "@apex/protocol/director";

import { AccountShell } from "../landing/account-shell";
import { ApexBadge, DirectorBadge } from "./shared";

/**
 * One of ApexBuild's own articles, read from the account dashboard
 * (`/knowledge/[slug]`). Workspace articles open inside their workspace's
 * Knowledge page instead, where the workspace's members can edit them.
 */
export function DashboardArticleScreen({
  article,
  overview,
}: {
  article: KnowledgeArticle;
  overview: PlatformOverview;
}) {
  return (
    <AccountShell
      actions={
        <Link
          className={buttonVariants({ size: "sm", variant: "outline" })}
          href="/knowledge"
        >
          <ArrowLeftIcon />
          All knowledge
        </Link>
      }
      overview={overview}
      title="Knowledge"
    >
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
    </AccountShell>
  );
}
