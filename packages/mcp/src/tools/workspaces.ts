// The account's context: who the key belongs to, which workspaces it can open,
// what the workspace's repositories and available runtimes are.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Repository } from "@apex/protocol/git";
import { ApexInputError } from "../client.ts";
import { ok, runTool, type ToolContext } from "./common.ts";

const WORKSPACE_ARG = "Workspace slug or id. Defaults to APEX_WORKSPACE, or your only workspace.";

/** Find a workspace repository by id, name or URL, as the update and delete tools take it. */
async function resolveRepository(
  client: ToolContext["client"],
  workspace: string,
  reference: string
): Promise<Repository> {
  const value = reference.trim();
  if (!value) throw new ApexInputError("Pass the repository's id, its name, or its URL.");
  const repos = await client.repositories(workspace);
  const lower = value.toLowerCase();
  const url = (text: string) => text.trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
  const match = repos.find(
    (repo) => repo.id === value || repo.name.toLowerCase() === lower || url(repo.url) === url(value)
  );
  if (match) return match;
  const names = repos.map((repo) => repo.name).join(", ");
  throw new ApexInputError(
    `No repository matches "${reference}" in ${workspace}.${names ? ` Repositories: ${names}.` : " It has none."}`
  );
}

/** One repository's settings, as update_repository reports them. */
function repositorySummary(repo: Repository): string {
  return `${repo.name} (id ${repo.id}) — ${repo.url} (default branch ${repo.defaultBranch}${repo.public ? ", public" : ""}${repo.readOnly ? ", read-only in this workspace" : ""}${repo.deleteBranchAfterMerge ? ", deletes merged branches" : ""})`;
}

export function registerWorkspaceTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show the Apex account this API key belongs to: name, email, server admin role, and key status. Start here when a call is refused.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(async () => {
        const { user } = await ctx.client.me();
        return ok(
          [
            `Apex account: ${user.name || user.email}`,
            `Email: ${user.email}`,
            `User id: ${user.id}`,
            `Server admin: ${user.serverAdmin ? "yes" : "no"}`,
            `Sign-in: ${[
              user.hasPassword ? "password" : null,
              ...user.providers,
            ]
              .filter(Boolean)
              .join(", ") || "none"}`,
            "",
            "The key can read and write everything this account can in its workspaces, except account security (password, API keys), which needs the browser.",
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "list_workspaces",
    {
      title: "List workspaces",
      description:
        "List the workspaces this account can open (every workspace of its organizations), with the slug or id the other tools take as `workspace`. The MCP server defaults to your only workspace; pass one when you have several.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(async () => {
        const workspaces = await ctx.client.workspaces();
        if (!workspaces.length) {
          return ok(
            "This account isn't in a workspace yet. Open Apex in the browser and create one at /onboarding."
          );
        }
        return ok(
          [
            `Workspaces (${workspaces.length}):`,
            ...workspaces.map(
              (workspace) =>
                `- ${workspace.slug} — "${workspace.name}" (${workspace.role}) · id ${workspace.id}${
                  workspace.organization ? ` · organization "${workspace.organization.name}"` : ""
                }${
                  workspace.description ? ` · ${workspace.description}` : ""
                }`
            ),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "list_repositories",
    {
      title: "List repositories",
      description:
        "List a workspace's git repositories: name, URL, default branch, description, and your own git access to each. Your agents clone and push only the ones you have access to; public and read-only repositories can be cloned but never pushed.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const repositories = await ctx.client.repositories(workspace);
        if (!repositories.length) {
          return ok(
            `No repositories in ${workspace}. An admin adds them with add_repository or under Workspace → Repositories.`
          );
        }
        return ok(
          [
            `Repositories in ${workspace} (${repositories.length}):`,
            ...repositories.map((repo) => {
              const access = repo.access
                ? `your access: ${repo.access.credentialName}`
                : repo.public
                  ? "public: read-only for you"
                  : "no access for you: connect it in Workspace → Repositories";
              const readOnly = repo.readOnly
                ? ", read-only in this workspace: agents clone it and never push"
                : "";
              const cleanup = repo.deleteBranchAfterMerge ? ", deletes merged branches" : "";
              return `- ${repo.name} — ${repo.url} (default branch ${repo.defaultBranch}${readOnly}${cleanup}, ${access})${repo.description ? ` · ${repo.description}` : ""}`;
            }),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "add_repository",
    {
      title: "Add a repository to a workspace",
      description:
        "Attach a git repository to a workspace by HTTPS URL. Workspace admins only. ApexBuild checks the URL and your own credential first (credential_id, or the best one of yours for its host), which becomes your access to it; pass public: true to add it without a credential, cloneable read-only by anyone. Optional: name (default from the URL), description, default_branch (default from the host), delete_branch_after_merge (ApexBuild deletes a session's branch after merging it) and read_only. Other members whose own credentials can read it are connected in the background.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        url: z.string().min(1).max(2_000).describe("HTTPS repository URL, e.g. https://github.com/acme/web."),
        name: z.string().min(1).max(80).optional().describe("Lowercase name agents use; default from the URL."),
        description: z.string().max(1_000).optional().describe("What the repository holds; agents choose by it."),
        default_branch: z.string().min(1).max(200).optional().describe("Default: the branch the host names."),
        credential_id: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("One of your own git credentials (id from the app's Settings → Git access)."),
        public: z
          .boolean()
          .optional()
          .describe("Add without a credential: anyone may clone it, read-only. Cannot be combined with credential_id."),
        delete_branch_after_merge: z
          .boolean()
          .optional()
          .describe("Delete a session's branch once its work is merged. Default off."),
        read_only: z
          .boolean()
          .optional()
          .describe("Read-only in this workspace: agents clone it and never push. Default off."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        if (args.public && args.credential_id) {
          throw new ApexInputError("Pass either public: true or credential_id, not both.");
        }
        const repository = await ctx.client.createRepository(workspace, {
          url: args.url.trim(),
          ...(args.name !== undefined && { name: args.name }),
          ...(args.description !== undefined && { description: args.description }),
          ...(args.default_branch !== undefined && { defaultBranch: args.default_branch }),
          ...(args.public
            ? { credentialId: null }
            : args.credential_id !== undefined
              ? { credentialId: args.credential_id }
              : {}),
          ...(args.delete_branch_after_merge !== undefined && {
            deleteBranchAfterMerge: args.delete_branch_after_merge,
          }),
          ...(args.read_only !== undefined && { readOnly: args.read_only }),
        });
        return ok(`Added ${repositorySummary(repository)}.`);
      })
  );

  server.registerTool(
    "update_repository",
    {
      title: "Change a repository's settings",
      description:
        "Change one of a workspace's repositories: name, description, default_branch, delete_branch_after_merge (ApexBuild deletes a session's branch after merging it), read_only, or refresh to read the default branch from the host again with your own access. Workspace admins only. `repository` is its id, its name or its URL; list_repositories shows them. Send only what changes.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        repository: z.string().min(1).max(2_000).describe("Repository id, name, or URL."),
        name: z.string().min(1).max(80).optional(),
        description: z.string().max(1_000).optional(),
        default_branch: z.string().min(1).max(200).optional(),
        delete_branch_after_merge: z.boolean().optional(),
        read_only: z.boolean().optional(),
        refresh: z.boolean().optional().describe("Read the default branch from the host again."),
      },
      annotations: { idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const repository = await resolveRepository(ctx.client, workspace, args.repository);
        const changes = {
          ...(args.name !== undefined && { name: args.name }),
          ...(args.description !== undefined && { description: args.description }),
          ...(args.default_branch !== undefined && { defaultBranch: args.default_branch }),
          ...(args.delete_branch_after_merge !== undefined && {
            deleteBranchAfterMerge: args.delete_branch_after_merge,
          }),
          ...(args.read_only !== undefined && { readOnly: args.read_only }),
          ...(args.refresh !== undefined && { refresh: args.refresh }),
        };
        if (!Object.keys(changes).length) {
          throw new ApexInputError(
            "Nothing to change. Pass at least one of name, description, default_branch, delete_branch_after_merge, read_only or refresh."
          );
        }
        const updated = await ctx.client.updateRepository(workspace, repository.id, changes);
        return ok(`Updated ${repositorySummary(updated)}.`);
      })
  );

  server.registerTool(
    "delete_repository",
    {
      title: "Remove a repository from a workspace",
      description:
        "Remove a repository from a workspace. Workspace admins only. Its settings and members' access rows go with it; branches already pushed to the host stay there. This can't be undone in the workspace. `repository` is its id, its name or its URL.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        repository: z.string().min(1).max(2_000).describe("Repository id, name, or URL."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const repository = await resolveRepository(ctx.client, workspace, args.repository);
        await ctx.client.deleteRepository(workspace, repository.id);
        return ok(
          `Removed ${repository.name} from ${workspace}. Branches already pushed to the host stay there.`
        );
      })
  );

  server.registerTool(
    "list_runtimes",
    {
      title: "List agent runtimes",
      description:
        "List the agent runtimes and models this server offers, with the thinking levels each model supports. Agents pick a runtime and model from this list.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(async () => {
        const runtimes = await ctx.client.runtimes();
        if (!runtimes.length) {
          return ok(
            "No runtime has reported its models yet. Check again in a minute."
          );
        }
        return ok(
          [
            "Runtimes:",
            ...runtimes.map((runtime) => {
              const models = runtime.models
                .map(
                  (model) =>
                    `${model.name}${model.thinking ? ` (${model.thinking.kind}: ${model.thinking.levels.join("/")}${model.thinking.defaultLevel ? `, default ${model.thinking.defaultLevel}` : ""})` : ""}`
                )
                .join("; ");
              return `- ${runtime.name} (${runtime.id}): ${models || "no models reported"} — ${runtime.description}`;
            }),
          ].join("\n")
        );
      })
  );
}
