// Browser-side client for the knowledge base: `/api/workspaces/{slug}/knowledge`
// (docs/knowledge-base.md §6.1).
import { request } from "@/lib/api-client";
import { workspaceApi } from "@/lib/workspaces/links";
import type {
  CreateKnowledgeRequest,
  KnowledgeArticle,
  KnowledgeArticleResponse,
  KnowledgeListResponse,
  KnowledgeSearchResponse,
  UpdateKnowledgeRequest,
} from "@apex/protocol/knowledge";

const articleUrl = (workspace: string, slug: string) =>
  workspaceApi(workspace, `/knowledge/${encodeURIComponent(slug)}`);

export const knowledgeApi = {
  /** Every article, without bodies: the workspace's and ApexBuild's. */
  list: (workspace: string) => request<KnowledgeListResponse>(workspaceApi(workspace, "/knowledge")),

  /** The search agents run, ranked the same way. */
  search: (workspace: string, query: string, limit = 20) =>
    request<KnowledgeSearchResponse>(
      workspaceApi(
        workspace,
        `/knowledge?${new URLSearchParams({ query, limit: String(limit) }).toString()}`
      )
    ),

  get: (workspace: string, slug: string) =>
    request<KnowledgeArticleResponse>(articleUrl(workspace, slug)).then((r) => r.article),

  create: (workspace: string, body: CreateKnowledgeRequest): Promise<KnowledgeArticle> =>
    request<KnowledgeArticleResponse>(workspaceApi(workspace, "/knowledge"), {
      method: "POST",
      body: JSON.stringify(body),
    }).then((r) => r.article),

  /** A 409 `ApiError` carries the current article in its `body`. */
  update: (workspace: string, slug: string, body: UpdateKnowledgeRequest): Promise<KnowledgeArticle> =>
    request<KnowledgeArticleResponse>(articleUrl(workspace, slug), {
      method: "PATCH",
      body: JSON.stringify(body),
    }).then((r) => r.article),

  remove: (workspace: string, slug: string) =>
    request<void>(articleUrl(workspace, slug), { method: "DELETE" }),
};
