// Knowledge base tools: search and read the
// workspace's articles and ApexBuild's, and write the workspace's as the API
// key's user. Besides the Knowledge page and a manager's confirmed chat
// writes, this is the way articles are written: agents inside Apex can only
// write a workspace article after their session's user confirms it.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  KnowledgeArticle,
  KnowledgeConflictResponse,
  KnowledgeListItem,
  KnowledgeSearchResult,
} from "@apex/protocol/knowledge";
import { z } from "zod";

import { ApexApiError } from "../client.ts";
import { ok, runTool, type ToolContext, when } from "./common.ts";

const WORKSPACE_ARG = "Workspace slug or id. Defaults to APEX_WORKSPACE, or your only workspace.";

const articleRef = z
  .string()
  .min(1)
  .max(120)
  .describe("The article's id (slug), e.g. `release-checklist` or `apex-merges`, as search_knowledge lists it.");

function articleLine(article: KnowledgeListItem): string {
  const origin =
    article.source === "apex"
      ? "ApexBuild's, read-only"
      : `updated ${when(article.updatedAt)}${article.updatedBy ? ` by ${article.updatedBy}` : ""}`;
  return `${article.slug} — ${article.title} (${origin})${article.summary ? `\n  ${article.summary}` : ""}`;
}

function resultLine(result: KnowledgeSearchResult): string {
  return `${articleLine(result)}${result.excerpt ? `\n  … ${result.excerpt}` : ""}`;
}

function articleText(article: KnowledgeArticle, prefix = ""): string {
  return [
    `${prefix}${articleLine(article)}`,
    `updatedAt: ${article.updatedAt} (pass it to update_knowledge_article)`,
    "",
    article.body || "(no body)",
  ].join("\n");
}

export function registerKnowledgeTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "search_knowledge",
    {
      title: "Search the knowledge base",
      description:
        "Search the workspace's knowledge base, the articles every agent in Apex can read: ApexBuild's own (how its features work) and the ones the workspace's members wrote (conventions, how-tos). `query` is a few words; results are ranked as agents get them. Without `query`, lists every article.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        query: z.string().max(200).optional().describe('A few words, e.g. "release checklist". Omit to list every article.'),
        limit: z.number().int().min(1).max(20).optional().describe("Most results (default 8)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const query = args.query?.trim();
        if (!query) {
          const list = await ctx.client.knowledge(workspace);
          return ok(
            [
              `This workspace's articles (${list.workspace.length}):`,
              ...(list.workspace.length ? list.workspace.map(articleLine) : ["(none yet)"]),
              "",
              `ApexBuild's articles (${list.apex.length}):`,
              ...list.apex.map(articleLine),
            ].join("\n")
          );
        }
        const found = await ctx.client.searchKnowledge(workspace, query, args.limit);
        if (!found.results.length) return ok(`No article in ${workspace} matches "${query}".`);
        return ok(
          [
            `Articles matching "${query}", best first${found.more ? " (more matched)" : ""}:`,
            ...found.results.map(resultLine),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "get_knowledge_article",
    {
      title: "Read a knowledge base article",
      description: "Read one knowledge base article in full: its title, summary, Markdown body and who last changed it.",
      inputSchema: { workspace: z.string().optional().describe(WORKSPACE_ARG), article: articleRef },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        return ok(articleText(await ctx.client.knowledgeArticle(workspace, args.article.trim())));
      })
  );

  server.registerTool(
    "create_knowledge_article",
    {
      title: "Write a knowledge base article",
      description:
        "Write a new article in the workspace's knowledge base, as you. Every agent of the workspace sees its title and can read it, so write it for agents: concrete, with examples that work. Never put secrets in it. Its id is made from the title.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        title: z.string().min(1).max(200).describe("One line."),
        summary: z.string().max(300).optional().describe("One line: what the article answers. Search shows it."),
        body: z.string().max(50_000).optional().describe("Markdown."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const article = await ctx.client.createKnowledgeArticle(workspace, {
          title: args.title,
          ...(args.summary !== undefined && { summary: args.summary }),
          ...(args.body !== undefined && { body: args.body }),
        });
        return ok(`Created ${articleLine(article)}\nupdatedAt: ${article.updatedAt}`);
      })
  );

  server.registerTool(
    "update_knowledge_article",
    {
      title: "Edit a knowledge base article",
      description:
        "Change a workspace article's title, summary or body; send only what changes. `updated_at` is the version you edited (get_knowledge_article shows it): if someone changed the article since, nothing is saved and the current version is returned. Without it, the article is read first and the edit applies to its current version. ApexBuild's own articles can't be edited.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        article: articleRef,
        title: z.string().min(1).max(200).optional(),
        summary: z.string().max(300).optional(),
        body: z.string().max(50_000).optional().describe("The whole new Markdown body."),
        updated_at: z.string().optional().describe("The article's updatedAt as you read it."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const slug = args.article.trim();
        const updatedAt = args.updated_at ?? (await ctx.client.knowledgeArticle(workspace, slug)).updatedAt;
        try {
          const article = await ctx.client.updateKnowledgeArticle(workspace, slug, {
            ...(args.title !== undefined && { title: args.title }),
            ...(args.summary !== undefined && { summary: args.summary }),
            ...(args.body !== undefined && { body: args.body }),
            updatedAt,
          });
          return ok(`Updated ${articleLine(article)}\nupdatedAt: ${article.updatedAt}`);
        } catch (error) {
          const current = error instanceof ApexApiError && error.status === 409
            ? (error.body as KnowledgeConflictResponse | null)?.article
            : undefined;
          if (!current) throw error;
          return {
            ...ok(articleText(current, `Not saved: ${error instanceof Error ? error.message : ""}\n\nThe article now:\n`)),
            isError: true,
          };
        }
      })
  );

  server.registerTool(
    "delete_knowledge_article",
    {
      title: "Delete a knowledge base article",
      description: "Delete a workspace article for good. ApexBuild's own articles can't be deleted.",
      inputSchema: { workspace: z.string().optional().describe(WORKSPACE_ARG), article: articleRef },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        await ctx.client.deleteKnowledgeArticle(workspace, args.article.trim());
        return ok(`Deleted ${args.article.trim()} from ${workspace}'s knowledge base.`);
      })
  );
}
