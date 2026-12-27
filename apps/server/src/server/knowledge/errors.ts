import type { KnowledgeArticle } from "@apex/protocol/knowledge";

/**
 * A bad knowledge base request. `status` is the HTTP status the route
 * answers; the tools turn it into a `ToolError`. A 409 carries the article as
 * it is now, so the editor can say who changed it.
 */
export class KnowledgeError extends Error {
  readonly status: number;
  readonly article?: KnowledgeArticle;
  
  constructor(
    message: string,
    status: number,
    article?: KnowledgeArticle
  ) {
    super(message);
    this.status = status;
    this.article = article;
    this.name = "KnowledgeError";
  }
}
