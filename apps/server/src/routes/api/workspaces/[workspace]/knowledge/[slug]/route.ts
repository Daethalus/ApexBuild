import type {
  KnowledgeArticleResponse,
  KnowledgeConflictResponse,
} from "@apex/protocol/knowledge";

import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import { isWorkspaceAdmin } from "../../../../../../lib/workspaces/types.ts";
import {
  deleteKnowledgeArticle,
  getKnowledgeArticle,
  KnowledgeError,
  requestedKnowledgeLevel,
  updateKnowledgeArticle,
  viewerLevel,
} from "../../../../../../server/knowledge/store.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

type Context = RouteContext<"/api/workspaces/[workspace]/knowledge/[slug]">;

const notFound = () => Response.json({ error: "Article not found" }, { status: 404 });

/** A store error as its response; a 409 carries the article as it is now. */
function errorResponse(err: KnowledgeError) {
  if (err.status === 409 && err.article) {
    const body: KnowledgeConflictResponse = { error: err.message, article: err.article };
    return Response.json(body, { status: 409 });
  }
  return Response.json({ error: err.message }, { status: err.status });
}

/**
 * One article with its body, workspace or built-in: `KnowledgeArticleResponse`.
 * A non-admin member gets 404 for a director-level article.
 */
export const GET = withApi(async (_request: Request, ctx: Context) => {
  const { workspace, slug } = await ctx.params;
  const access = await requireWorkspace(workspace);
  const article = await getKnowledgeArticle(
    access.workspaceId,
    slug,
    viewerLevel(access.role)
  );
  if (!article) return notFound();
  const body: KnowledgeArticleResponse = { article };
  return Response.json(body);
});

/**
 * Edit a workspace article. Body: `UpdateKnowledgeRequest`, whose `updatedAt`
 * is the version the editor loaded: an article changed since answers `409`
 * `KnowledgeConflictResponse`. Only workspace admins may set
 * `level: "director"` or edit a director-level article. ApexBuild's articles
 * answer 403.
 */
export const PATCH = withApi(async (request: Request, ctx: Context) => {
  const { workspace, slug } = await ctx.params;
  const access = await requireWorkspace(workspace);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    if (requestedKnowledgeLevel(body) === "director" && !isWorkspaceAdmin(access.role)) {
      return Response.json(
        { error: "Only workspace admins can write director-level articles" },
        { status: 403 }
      );
    }
    if (!(await getKnowledgeArticle(access.workspaceId, slug, viewerLevel(access.role)))) {
      return notFound();
    }
    const article = await updateKnowledgeArticle(access.workspaceId, access.user.id, slug, body);
    if (!article) return notFound();
    const response: KnowledgeArticleResponse = { article };
    return Response.json(response);
  } catch (err) {
    if (err instanceof KnowledgeError) return errorResponse(err);
    throw err;
  }
});

/**
 * Delete a workspace article for good. A non-admin member can't see or delete
 * a director-level article; ApexBuild's articles answer 403.
 */
export const DELETE = withApi(async (_request: Request, ctx: Context) => {
  const { workspace, slug } = await ctx.params;
  const access = await requireWorkspace(workspace);
  try {
    if (!(await getKnowledgeArticle(access.workspaceId, slug, viewerLevel(access.role)))) {
      return notFound();
    }
    if (!(await deleteKnowledgeArticle(access.workspaceId, slug))) return notFound();
  } catch (err) {
    if (err instanceof KnowledgeError) return errorResponse(err);
    throw err;
  }
  return new Response(null, { status: 204 });
});
