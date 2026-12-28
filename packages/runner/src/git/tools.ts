// The git tools the runner offers next to the platform tools. They are
// ordinary AgentTools, so Claude reaches them through the `mcp__apex` server
// like platform tools, also in guarded mode. The network work and the safe
// git environment live in workspace.ts; this file only defines the tool
// interface and its JSON Schemas.
import type { AgentTool } from "@apex/agent";

export type GitToolResult = { text: string; isError: boolean };

export type GitToolHandlers = {
  clone(input: Record<string, unknown>, signal: AbortSignal): Promise<GitToolResult>;
  fetch(input: Record<string, unknown>, signal: AbortSignal): Promise<GitToolResult>;
  push(input: Record<string, unknown>, signal: AbortSignal): Promise<GitToolResult>;
};

export function gitTools(handlers: GitToolHandlers): AgentTool[] {
  return [
    {
      name: "clone_repository",
      description:
        "Clone a workspace repository into ./<repository> in your working directory and check out your session branch, or the branch/from you name. If it is already cloned, reports its state without changing it.",
      inputSchema: {
        type: "object",
        properties: {
          repository: { type: "string", description: "The repository's name in this workspace." },
          branch: { type: "string", description: "Branch to check out. Default: your session branch." },
          from: { type: "string", description: "Branch a new branch starts from. Default: the default branch." },
        },
        required: ["repository"],
        additionalProperties: false,
      },
      execute: (input, signal) => handlers.clone(input, signal),
    },
    {
      name: "fetch_repository",
      description:
        "Fetch the latest refs from the repository's origin (git fetch --prune). The agent merges or rebases with git in the shell.",
      inputSchema: {
        type: "object",
        properties: {
          repository: { type: "string", description: "The repository's name in this workspace." },
        },
        required: ["repository"],
        additionalProperties: false,
      },
      execute: (input, signal) => handlers.fetch(input, signal),
    },
    {
      name: "push_repository",
      description:
        "Commit any uncommitted changes, then push the current branch to the same branch on origin. Never pushes a default branch and never force-pushes.",
      inputSchema: {
        type: "object",
        properties: {
          repository: { type: "string", description: "The repository's name in this workspace." },
          message: { type: "string", description: "Commit message for uncommitted changes." },
        },
        required: ["repository"],
        additionalProperties: false,
      },
      execute: (input, signal) => handlers.push(input, signal),
    },
  ];
}
