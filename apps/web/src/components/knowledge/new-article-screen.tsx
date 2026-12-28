import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { useLayoutEffect, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { knowledgeApi } from "@/lib/knowledge/client";
import { workspaceHref } from "@/lib/workspaces/links";
import { isWorkspaceAdmin } from "@/lib/workspaces/types";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

import { PageHeader } from "../page-header";
import { messageOf } from "../tasks/task-meta";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import { type ArticleDraft, ArticleEditor } from "./article-editor";

const EMPTY: ArticleDraft = { title: "", summary: "", body: "", level: "workspace" };

/** Write a workspace article. Its id (slug) is made from the title. */
export function NewArticleScreen() {
  const workspace = useWorkspaceSlug();
  const { role } = useWorkspaces();
  const canWriteDirectorLevel = role !== null && isWorkspaceAdmin(role);
  const router = useRouter();
  const [draft, setDraft] = useState<ArticleDraft>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The router (`@/router/keep-alive`) hides pages instead of unmounting them, so
  // the form would keep the last draft when visited again. Reset it on hide.
  useLayoutEffect(
    () => () => {
      setDraft(EMPTY);
      setSaving(false);
      setError(null);
    },
    []
  );

  const submit = async () => {
    if (saving) return;
    if (!draft.title.trim()) {
      setError("Give the article a title.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const article = await knowledgeApi.create(workspace, draft);
      // Replace, so going back from the new article returns to the list.
      router.replace(workspaceHref(workspace, `/knowledge/${encodeURIComponent(article.slug)}`));
    } catch (err) {
      setError(messageOf(err, "Could not create the article."));
      setSaving(false);
    }
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader
        tabTitle="New article"
        title={
          <>
            <Link
              className="text-muted-foreground hover:text-foreground"
              href={workspaceHref(workspace, "/knowledge")}
            >
              Knowledge
            </Link>
            <span className="mx-1.5 text-muted-foreground">/</span>
            New article
          </>
        }
      >
        <Link
          className={buttonVariants({ size: "sm", variant: "ghost" })}
          href={workspaceHref(workspace, "/knowledge")}
        >
          Cancel
        </Link>
        <Button disabled={saving || !draft.title.trim()} form="new-article" size="sm" type="submit">
          {saving && <Spinner className="size-3.5" />}
          Create article
        </Button>
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ArticleEditor
          draft={draft}
          error={error}
          id="new-article"
          onChange={setDraft}
          onSubmit={() => void submit()}
          showLevel={canWriteDirectorLevel}
        />
      </div>
    </main>
  );
}
