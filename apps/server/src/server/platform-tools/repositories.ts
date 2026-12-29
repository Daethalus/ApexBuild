// Repository tool: tells an agent which repositories the workspace has, so it
// can pick one by its description before calling clone_repository.
import { listRepositoryInfo } from "../git-store.ts";
import type { ToolContext } from "./types.ts";

type ListRepositoriesInput = { query?: string };

export const repositoryTools = {
  async listRepositories(ctx: ToolContext, input: ListRepositoriesInput) {
    const repositories = await listRepositoryInfo(ctx.workspaceId, ctx.sessionId, input.query);
    if (!repositories.length) {
      return input.query
        ? `No repository you can use in this workspace matches "${input.query}".`
        : "There are no repositories you can use: the workspace has none, or the user this session works for has no git access to them. They add a token or connect GitHub in Settings → Git access, then connect the repositories in Workspace → Repositories.";
    }
    return JSON.stringify(repositories);
  },
};
