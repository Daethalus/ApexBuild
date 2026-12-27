import {
  KNOWLEDGE_LIMITS,
  type KnowledgeArticleResponse,
  type KnowledgeListResponse,
  type KnowledgeSearchResponse,
} from "@apex/protocol/knowledge";

import { requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";
import { isWorkspaceAdmin } from "../../../../../lib/workspaces/types.ts";
import { DEFAULT_SEARCH_LIMIT, searchKnowledge } from "../../../../../server/knowledge/search.ts";
import {
  createKnowledgeArticle,
  KnowledgeError,
  listKnowledge,
  requestedKnowledgeLevel,
  viewerLevel,
} from "../../../../../server/knowledge/store.ts";
import { db } from "../../../../../server/db/index.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * The knowledge base. Without `query`: every
 * article of the workspace (most recently updated first) and ApexBuild's (by
 * title), without bodies, as `KnowledgeListResponse`. With `query` (and
 * optionally `limit`, 1–20): the same search agents run, as
 * `KnowledgeSearchResponse`. A non-admin member sees workspace-level articles
 * only; an admin manages director-level ones too.
 */
export const GET = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/knowledge">) => {
    const { workspace } = await ctx.params;
    const access = await requireWorkspace(workspace);
    const level = viewerLevel(access.role);
    const params = new URL(request.url).searchParams;
    const query = params.get("query")?.trim() ?? "";
    if (!query) {
      const body: KnowledgeListResponse = await listKnowledge(access.workspaceId, level);
      return Response.json(body);
    }
    if (query.length > KNOWLEDGE_LIMITS.query) {
      return Response.json(
        { error: `\`query\` must be at most ${KNOWLEDGE_LIMITS.query} characters` },
        { status: 400 }
      );
    }
    const limitParam = params.get("limit");
    const limit = limitParam === null ? DEFAULT_SEARCH_LIMIT : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > KNOWLEDGE_LIMITS.searchLimit) {
      return Response.json(
        { error: `\`limit\` must be a whole number from 1 to ${KNOWLEDGE_LIMITS.searchLimit}` },
        { status: 400 }
      );
    }
    try {
      const body: KnowledgeSearchResponse = await searchKnowledge(
        db(),
        access.workspaceId,
        query,
        { level, limit }
      );
      return Response.json(body);
    } catch (err) {
      if (err instanceof KnowledgeError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }
);

/**
 * Write a workspace article as the signed-in member. Body:
 * `CreateKnowledgeRequest`; the slug is generated from the title. A
 * director-level article needs a workspace admin. Answers
 * `201 KnowledgeArticleResponse`.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/knowledge">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId, role } = await requireWorkspace(workspace);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    try {
      if (requestedKnowledgeLevel(body) === "director" && !isWorkspaceAdmin(role)) {
        return Response.json(
          { error: "Only workspace admins can write director-level articles" },
          { status: 403 }
        );
      }
      const article = await createKnowledgeArticle(workspaceId, user.id, body);
      const response: KnowledgeArticleResponse = { article };
      return Response.json(response, { status: 201 });
    } catch (err) {
      if (err instanceof KnowledgeError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }
);
