import { PencilIcon, Trash2Icon } from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { useEffect, useLayoutEffect, useState } from "react";

import { MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { ApiError } from "@/lib/api-client";
import { knowledgeApi } from "@/lib/knowledge/client";
import { workspaceHref } from "@/lib/workspaces/links";
import { isWorkspaceAdmin } from "@/lib/workspaces/types";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { KnowledgeArticle, KnowledgeConflictResponse } from "@apex/protocol/knowledge";

import { PageHeader } from "../page-header";
import { fullDate, messageOf, timeAgo } from "../tasks/task-meta";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import { type ArticleDraft, ArticleEditor } from "./article-editor";
import { ApexBadge, DirectorBadge } from "./shared";

type LoadState = "loading" | "ready" | "not-found" | "error";

/** Someone else saved the article while it was being edited: their version. */
type Conflict = { article: KnowledgeArticle };

const draftOf = (article: KnowledgeArticle): ArticleDraft => ({
  title: article.title,
  summary: article.summary,
  body: article.body,
  level: article.level,
});

/** One article: read it, and edit or delete it when it is the workspace's. */
export function ArticleScreen({ slug }: { slug: string }) {
  const workspace = useWorkspaceSlug();
  const { role } = useWorkspaces();
  const canWriteDirectorLevel = role !== null && isWorkspaceAdmin(role);
  const router = useRouter();
  const [article, setArticle] = useState<KnowledgeArticle | null>(null);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  /** The edit in progress, and the version it started from. */
  const [editing, setEditing] = useState<{ draft: ArticleDraft; base: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // (Re)load every time the page is shown, so it never shows a stale copy.
  useEffect(() => {
    let cancelled = false;
    knowledgeApi.get(workspace, slug).then(
      (loaded) => {
        if (cancelled) return;
        setArticle(loaded);
        setLoadState("ready");
      },
      (err) => {
        if (cancelled) return;
        setLoadState(err instanceof ApiError && err.status === 404 ? "not-found" : "error");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [slug, workspace]);

  // The router (`@/router/keep-alive`) hides pages instead of unmounting them:
  // leave edit mode when the page is hidden, so a later visit starts fresh.
  useLayoutEffect(
    () => () => {
      setEditing(null);
      setConflict(null);
      setError(null);
    },
    []
  );

  // Director-level articles are admin-only, like the editor that writes them.
  const editable =
    article?.source === "workspace" &&
    (article.level !== "director" || canWriteDirectorLevel);

  const startEditing = () => {
    if (!article) return;
    setEditing({ draft: draftOf(article), base: article.updatedAt });
    setConflict(null);
    setError(null);
  };

  const save = async () => {
    if (!article || !editing || saving) return;
    if (!editing.draft.title.trim()) {
      setError("Give the article a title.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await knowledgeApi.update(workspace, article.slug, {
        ...editing.draft,
        updatedAt: editing.base,
      });
      setArticle(saved);
      setEditing(null);
      setConflict(null);
    } catch (err) {
      const current = err instanceof ApiError && err.status === 409
        ? (err.body as KnowledgeConflictResponse | undefined)?.article
        : undefined;
      if (current) {
        setConflict({ article: current });
      } else {
        setError(messageOf(err, "Could not save the article."));
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!article) return;
    setDeleting(true);
    try {
      await knowledgeApi.remove(workspace, article.slug);
      router.push(workspaceHref(workspace, "/knowledge"));
    } catch (err) {
      setError(messageOf(err, "Could not delete the article."));
      setConfirmDelete(false);
      setDeleting(false);
    }
  };

  const breadcrumb = (
    <>
      <Link
        className="text-muted-foreground hover:text-foreground"
        href={workspaceHref(workspace, "/knowledge")}
      >
        Knowledge
      </Link>
      <span className="mx-1.5 text-muted-foreground">/</span>
      {article?.title ?? slug}
    </>
  );

  if (loadState !== "ready" || !article) {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <PageHeader tabTitle="Article" title={breadcrumb} />
        <div className="mx-auto w-full max-w-3xl px-5 pt-8 text-muted-foreground text-sm sm:px-10">
          {loadState === "loading"
            ? "Loading the article…"
            : loadState === "not-found"
              ? "There is no such article in this workspace."
              : "Couldn't load the article. Reload the page to try again."}
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader tabTitle={article.title} title={breadcrumb}>
        {/*
          Keyed: without keys React would turn the Edit button into the Save
          button in place, and the click that opened the editor would then
          submit it (a click's default action runs after React re-renders).
        */}
        {editing ? (
          <>
            <Button
              disabled={saving}
              key="cancel"
              onClick={() => {
                setEditing(null);
                setConflict(null);
                setError(null);
              }}
              size="sm"
              variant="ghost"
            >
              Cancel
            </Button>
            <Button
              disabled={saving || !editing.draft.title.trim()}
              form="edit-article"
              key="save"
              size="sm"
              type="submit"
            >
              {saving && <Spinner className="size-3.5" />}
              Save
            </Button>
          </>
        ) : (
          editable && (
            <>
              <Button
                aria-label="Delete the article"
                key="delete"
                onClick={() => setConfirmDelete(true)}
                size="icon-sm"
                title="Delete…"
                variant="ghost"
              >
                <Trash2Icon />
              </Button>
              <Button key="edit" onClick={startEditing} size="sm" variant="outline">
                <PencilIcon />
                Edit
              </Button>
            </>
          )
        )}
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {editing ? (
          <ArticleEditor
            draft={editing.draft}
            error={error}
            footer={
              conflict && (
                <ConflictNotice
                  conflict={conflict}
                  onKeepMine={() => {
                    // Save over their version on the next Save.
                    setEditing({ draft: editing.draft, base: conflict.article.updatedAt });
                    setArticle(conflict.article);
                    setConflict(null);
                  }}
                  onUseTheirs={() => {
                    setArticle(conflict.article);
                    setEditing({ draft: draftOf(conflict.article), base: conflict.article.updatedAt });
                    setConflict(null);
                  }}
                />
              )
            }
            id="edit-article"
            onChange={(draft) => setEditing({ ...editing, draft })}
            onSubmit={() => void save()}
            showLevel={canWriteDirectorLevel}
          />
        ) : (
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
              {article.source === "apex" ? (
                "Part of ApexBuild: it changes with the app, and can't be edited here."
              ) : (
                <time dateTime={article.updatedAt} title={fullDate(article.updatedAt)}>
                  Updated {timeAgo(article.updatedAt)}
                  {article.updatedBy ? ` by ${article.updatedBy}` : ""}
                </time>
              )}
            </p>
            {error && (
              <p className="mt-3 text-destructive text-sm" role="alert">
                {error}
              </p>
            )}
            <div className="mt-6 text-sm leading-relaxed">
              {article.body ? (
                <MessageResponse>{article.body}</MessageResponse>
              ) : (
                <p className="text-muted-foreground">This article has no body yet.</p>
              )}
            </div>
          </article>
        )}
      </div>

      <Dialog onOpenChange={setConfirmDelete} open={confirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this article?</DialogTitle>
            <DialogDescription>
              “{article.title}” is deleted for good, and agents can no longer find it.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button disabled={deleting} onClick={remove} variant="destructive">
              {deleting && <Spinner className="size-3.5" />}
              Delete article
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function ConflictNotice({
  conflict,
  onKeepMine,
  onUseTheirs,
}: {
  conflict: Conflict;
  onKeepMine: () => void;
  onUseTheirs: () => void;
}) {
  return (
    <div
      className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm"
      role="alert"
    >
      <p>
        {conflict.article.updatedBy ?? "Someone"} changed this article{" "}
        {timeAgo(conflict.article.updatedAt)}, after you started editing. Your changes aren&apos;t
        saved yet.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button onClick={onUseTheirs} size="sm" variant="outline">
          Use their version
        </Button>
        <Button onClick={onKeepMine} size="sm" variant="outline">
          Keep mine, save over theirs
        </Button>
      </div>
    </div>
  );
}
