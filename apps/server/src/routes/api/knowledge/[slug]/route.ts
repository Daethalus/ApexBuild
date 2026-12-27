import { isBuiltinSlug } from "@apex/protocol/knowledge";

import type { RouteContext } from "../../../../http/route.ts";
import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { getKnowledgeArticle } from "../../../../server/knowledge/store.ts";

/**
 * One of ApexBuild's own articles: `{ article }`. Workspace articles are at
 * `/api/workspaces/:workspace/knowledge/:slug`, because a slug is only unique
 * inside its workspace.
 */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/knowledge/[slug]">) => {
  await requireUser();
  const { slug } = await ctx.params;
  const article = isBuiltinSlug(slug) ? await getKnowledgeArticle(null, slug, "director") : null;
  if (!article) return Response.json({ error: "Article not found" }, { status: 404 });
  return Response.json({ article });
});
