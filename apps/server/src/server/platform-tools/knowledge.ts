// Knowledge base tools: search and read
// ApexBuild's own articles and the ones this workspace's members wrote, and
// the manager-only writes to the workspace's articles. Every write waits for
// the user's own confirmation, the same one-time code `github_api` uses
// (`tool-confirmations.ts`): an agent can propose a standing change, but only
// a person's reply confirms it. The workspace comes from the calling run,
// never from tool input.
import type {
  CreateKnowledgeArticleInput,
  DeleteKnowledgeArticleInput,
  KnowledgeConfirmationRequest,
  ReadKnowledgeInput,
  SearchKnowledgeInput,
  UpdateKnowledgeArticleInput,
} from "@apex/protocol/tools";
import type { KnowledgeArticle } from "@apex/protocol/knowledge";

import { resolveWorkspace, workspaceRole } from "../workspaces-store.ts";

import type { Tx } from "../db/index.ts";
import { KnowledgeError } from "../knowledge/errors.ts";
import { DEFAULT_SEARCH_LIMIT, searchKnowledge } from "../knowledge/search.ts";
import {
  createKnowledgeArticle,
  deleteKnowledgeArticle,
  getKnowledgeArticle,
  updateKnowledgeArticle,
} from "../knowledge/store.ts";
import {
  confirmationFingerprint,
  requestConfirmation,
  spendConfirmation,
} from "../tool-confirmations.ts";
import { ToolError, type ToolContext } from "./types.ts";

const json = (value: unknown) => JSON.stringify(value);

/** What this caller may see: a director sees both levels, workspace agents one. */
const levelOf = (ctx: ToolContext) => (ctx.role === "director" ? "director" : "workspace");

/**
 * The workspace a knowledge call reads: the run's own, or one a director names
 * by slug/id after the same membership check every other tool uses. Null when
 * a director session has no workspace anchor yet: only ApexBuild's own
 * articles are in scope then.
 */
async function scopeFor(
  ctx: ToolContext,
  ref: string | undefined
): Promise<{ id: string; slug: string } | null> {
  if (!ref) {
    return ctx.workspaceId ? { id: ctx.workspaceId, slug: ctx.workspaceSlug } : null;
  }
  if (ctx.role !== "director") {
    throw new ToolError("Only a director can search another workspace's knowledge.");
  }
  const workspace = await resolveWorkspace(ref.trim());
  if (!workspace) throw new ToolError("Workspace not found");
  if (!ctx.userId || !(await workspaceRole(ctx.userId, workspace.id))) {
    throw new ToolError("You don't have access to this workspace.");
  }
  return { id: workspace.id, slug: workspace.slug };
}

/** The article's page, so an agent can link it in a reply. */
const articleUrl = (workspaceSlug: string, slug: string) =>
  `/${workspaceSlug}/knowledge/${slug}`;

/** A store error as the model reads it. */
function toolErrorOf(err: unknown): never {
  if (err instanceof KnowledgeError) throw new ToolError(err.message);
  throw err;
}

/** The workspace a manager writes in: its run's own. */
function workspaceOf(ctx: ToolContext): string {
  if (!ctx.workspaceId) {
    throw new ToolError("A manager can only write the knowledge base of the workspace it works in.");
  }
  return ctx.workspaceId;
}

/** The user whose reply confirms a write: the session's user. */
function userOf(ctx: ToolContext): string {
  if (!ctx.userId) throw new ToolError("This session has no user to confirm the change.");
  return ctx.userId;
}

/** A title or summary on one line, trimmed. */
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** `text` cut to `max` characters, with an ellipsis when it was cut. */
const clipRaw = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/**
 * The confirmation's details stay small enough that the JSON answer fits the
 * first 4,000 characters the runner keeps for the chat, even if the text is
 * mostly quotes or control characters that JSON escapes. `max` bounds the
 * escaped details.
 */
function clipDetails(text: string, max = 900): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const sample = trimmed.length > max ? trimmed.slice(0, max) : trimmed;
  if (JSON.stringify(sample).length - 2 <= max) {
    return trimmed.length > max ? `${sample}…` : sample;
  }
  let out = "";
  let size = 0;
  for (const char of sample) {
    const escaped = JSON.stringify(char).slice(1, -1);
    if (size + escaped.length > max - 1) break;
    out += char;
    size += escaped.length;
  }
  return `${out}…`;
}

/** What a created or updated article returns: the article, not its body. */
function articleResult(ctx: ToolContext, article: KnowledgeArticle) {
  return {
    article: article.slug,
    source: article.source,
    title: article.title,
    summary: article.summary,
    updatedAt: article.updatedAt,
    updatedBy: article.updatedBy,
    url: articleUrl(ctx.workspaceSlug, article.slug),
  };
}

/**
 * Run a knowledge write, asking for the user's confirmation first. Without `confirmation` it changes nothing
 * and answers with the code; with it, the code must be for this exact request
 * in this session and the user's latest message must confirm it.
 */
async function withConfirmation(
  ctx: ToolContext,
  userId: string,
  spec: {
    tool: "create_knowledge_article" | "update_knowledge_article" | "delete_knowledge_article";
    fingerprint: string;
    action: string;
    reason: string;
    details?: string;
    confirmation?: string;
  },
  act: () => Promise<string>
): Promise<string> {
  if (!spec.confirmation) {
    const { code, expiresAt } = await requestConfirmation({
      sessionId: ctx.sessionId,
      userId,
      runId: ctx.run.id,
      tool: spec.tool,
      fingerprint: spec.fingerprint,
      action: spec.action,
      reason: spec.reason,
    });
    const details = spec.details ? clipDetails(spec.details) : undefined;
    return json({
      confirmationRequired: true,
      code,
      action: spec.action,
      reason: spec.reason,
      ...(details && { details }),
      workspace: ctx.workspaceSlug,
      expiresAt: expiresAt.toISOString(),
      instructions: `Nothing was changed: the user must confirm this call first, because ${spec.reason}. Tell them exactly what it will change and why, ask them to reply "confirm ${code}" (the chat shows them a Confirm button), and end your turn. Only when their next message is "confirm ${code}", make the same call again with confirmation "${code}". If they say anything else, don't make it. The code works once, for this exact request, until ${expiresAt.toISOString()}.`,
    } satisfies KnowledgeConfirmationRequest);
  }
  const problem = await spendConfirmation({
    sessionId: ctx.sessionId,
    userId,
    runId: ctx.run.id,
    tool: spec.tool,
    fingerprint: spec.fingerprint,
    code: spec.confirmation,
  });
  if (problem) throw new ToolError(problem);
  return act();
}

export const knowledgeTools = {
  async searchKnowledge(ctx: ToolContext, input: SearchKnowledgeInput, tx: Tx) {
    const scope = await scopeFor(ctx, input.workspace);
    let found;
    try {
      found = await searchKnowledge(tx, scope?.id ?? null, input.query, {
        level: levelOf(ctx),
        limit: input.limit ?? DEFAULT_SEARCH_LIMIT,
      });
    } catch (err) {
      if (err instanceof KnowledgeError) throw new ToolError(err.message);
      throw err;
    }
    return json({
      results: found.results.map((result) => ({
        article: result.slug,
        source: result.source,
        title: result.title,
        summary: result.summary,
        excerpt: result.excerpt,
        updatedAt: result.updatedAt,
      })),
      more: found.more,
      ...(!found.results.length && {
        note: "No article matches. Try other or fewer words, or answer without the knowledge base.",
      }),
    });
  },

  async readKnowledge(ctx: ToolContext, input: ReadKnowledgeInput, tx: Tx) {
    const scope = await scopeFor(ctx, input.workspace);
    const slug = input.article.trim().toLowerCase();
    const article = slug
      ? await getKnowledgeArticle(scope?.id ?? null, slug, levelOf(ctx), tx)
      : null;
    if (!article) {
      throw new ToolError(`No article "${input.article.trim()}". search_knowledge finds articles.`);
    }
    return json({
      article: article.slug,
      source: article.source,
      title: article.title,
      summary: article.summary,
      body: article.body,
      updatedAt: article.updatedAt,
      updatedBy: article.updatedBy,
      ...(scope && { url: articleUrl(scope.slug, article.slug) }),
    });
  },

  /**
   * Add a workspace article. Without `confirmation`, asks the user first;
   * with it, creates the article as the session's user.
   */
  async createKnowledgeArticle(ctx: ToolContext, input: CreateKnowledgeArticleInput) {
    const workspaceId = workspaceOf(ctx);
    const userId = userOf(ctx);
    const title = oneLine(input.title);
    if (!title) throw new ToolError("`title` must not be empty.");
    const summary = input.summary?.trim() ?? "";
    const body = input.body?.trim() ?? "";
    const details = [
      `Title: ${title}`,
      `Summary: ${summary ? oneLine(summary) : "(none)"}`,
      `Body (${body.length} characters):`,
      body ? clipRaw(body, 500) : "(empty)",
    ].join("\n");
    const fingerprint = confirmationFingerprint({
      workspaceId,
      tool: "create_knowledge_article",
      title: input.title,
      summary: input.summary ?? null,
      body: input.body ?? null,
    });
    const action = `Create knowledge article "${title.slice(0, 100)}"`;
    return withConfirmation(
      ctx,
      userId,
      {
        tool: "create_knowledge_article",
        fingerprint,
        action,
        reason: "it adds an article every agent of this workspace can read",
        details,
        confirmation: input.confirmation,
      },
      async () => {
        try {
          const article = await createKnowledgeArticle(workspaceId, userId, {
            title: input.title,
            ...(input.summary !== undefined && { summary: input.summary }),
            ...(input.body !== undefined && { body: input.body }),
            level: "workspace",
          });
          return json(articleResult(ctx, article));
        } catch (err) {
          toolErrorOf(err);
        }
      }
    );
  },

  /**
   * Change a workspace article's title, summary or body. Only workspace-level
   * article rows are reachable: ApexBuild's own and director-level ones are
   * refused before anything is asked.
   */
  async updateKnowledgeArticle(
    ctx: ToolContext,
    input: UpdateKnowledgeArticleInput,
    tx: Tx
  ) {
    const workspaceId = workspaceOf(ctx);
    const userId = userOf(ctx);
    const slug = input.article.trim().toLowerCase();
    if (input.title === undefined && input.summary === undefined && input.body === undefined) {
      throw new ToolError("Provide `title`, `summary` or `body` to change.");
    }
    if (input.title !== undefined && !oneLine(input.title)) {
      throw new ToolError("`title` must not be empty.");
    }
    const current = await getKnowledgeArticle(workspaceId, slug, "workspace", tx);
    if (!current) {
      throw new ToolError(
        `No article "${input.article.trim()}". search_knowledge finds workspace articles; ApexBuild's own articles can't be edited here.`
      );
    }
    if (current.source === "apex") {
      throw new ToolError(
        "ApexBuild's articles are part of the app and can't be edited here."
      );
    }
    if (input.updatedAt !== undefined) {
      const parsed = Date.parse(input.updatedAt);
      if (Number.isNaN(parsed)) {
        throw new ToolError("`updatedAt` must be the article's `updatedAt` from read_knowledge.");
      }
      if (parsed !== Date.parse(current.updatedAt)) {
        throw new ToolError(
          `The article was changed since you loaded it. Read it again with read_knowledge, then make the change on the current version (updatedAt ${current.updatedAt}).`
        );
      }
    }
    const updatedAt = current.updatedAt;
    const changed = [
      input.title !== undefined ? "title" : null,
      input.summary !== undefined ? "summary" : null,
      input.body !== undefined ? "body" : null,
    ].filter((field): field is string => field !== null);
    const details = [
      `Article: ${current.slug} — ${oneLine(current.title)}`,
      ...(input.title !== undefined ? [`Title: ${oneLine(input.title)}`] : []),
      ...(input.summary !== undefined
        ? [`Summary: ${input.summary.trim() ? oneLine(input.summary) : "(empty)"}`]
        : []),
      ...(input.body !== undefined
        ? [
            `Body (${input.body.trim().length} characters):`,
            input.body.trim() ? clipRaw(input.body.trim(), 500) : "(empty)",
          ]
        : []),
    ].join("\n");
    const fingerprint = confirmationFingerprint({
      workspaceId,
      tool: "update_knowledge_article",
      article: slug,
      title: input.title ?? null,
      summary: input.summary ?? null,
      body: input.body ?? null,
      updatedAt,
    });
    const action = `Update knowledge article "${oneLine(current.title).slice(0, 100)}" (${current.slug})`;
    return withConfirmation(
      ctx,
      userId,
      {
        tool: "update_knowledge_article",
        fingerprint,
        action,
        reason: `it changes the ${changed.join(", ")} of an article every agent of this workspace can read`,
        details,
        confirmation: input.confirmation,
      },
      async () => {
        try {
          const article = await updateKnowledgeArticle(
            workspaceId,
            userId,
            slug,
            {
              ...(input.title !== undefined && { title: input.title }),
              ...(input.summary !== undefined && { summary: input.summary }),
              ...(input.body !== undefined && { body: input.body }),
              updatedAt,
            },
            { level: "workspace" }
          );
          if (!article) {
            throw new ToolError(`No article "${input.article.trim()}".`);
          }
          return json(articleResult(ctx, article));
        } catch (err) {
          toolErrorOf(err);
        }
      }
    );
  },

  /**
   * Delete a workspace article for good. Only workspace-level article rows are
   * reachable: ApexBuild's own and director-level ones are refused first.
   */
  async deleteKnowledgeArticle(
    ctx: ToolContext,
    input: DeleteKnowledgeArticleInput,
    tx: Tx
  ) {
    const workspaceId = workspaceOf(ctx);
    const userId = userOf(ctx);
    const slug = input.article.trim().toLowerCase();
    const current = await getKnowledgeArticle(workspaceId, slug, "workspace", tx);
    if (!current) {
      throw new ToolError(
        `No article "${input.article.trim()}". search_knowledge finds workspace articles; ApexBuild's own articles can't be deleted here.`
      );
    }
    if (current.source === "apex") {
      throw new ToolError(
        "ApexBuild's articles are part of the app and can't be deleted here."
      );
    }
    const details = [
      `Article: ${current.slug} — ${oneLine(current.title)}`,
      `Summary: ${current.summary ? oneLine(current.summary) : "(none)"}`,
      `Body (${current.body.length} characters):`,
      current.body ? clipRaw(current.body, 500) : "(empty)",
    ].join("\n");
    const fingerprint = confirmationFingerprint({
      workspaceId,
      tool: "delete_knowledge_article",
      article: slug,
    });
    const action = `Delete knowledge article "${oneLine(current.title).slice(0, 100)}" (${current.slug})`;
    return withConfirmation(
      ctx,
      userId,
      {
        tool: "delete_knowledge_article",
        fingerprint,
        action,
        reason: "it deletes an article every agent of this workspace reads, for good",
        details,
        confirmation: input.confirmation,
      },
      async () => {
        try {
          const deleted = await deleteKnowledgeArticle(workspaceId, slug, {
            level: "workspace",
          });
          if (!deleted) {
            throw new ToolError(`No article "${input.article.trim()}".`);
          }
          return json({
            article: current.slug,
            source: "workspace",
            title: current.title,
            deleted: true,
          });
        } catch (err) {
          toolErrorOf(err);
        }
      }
    );
  },
};
