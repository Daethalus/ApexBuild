// The `model-usage <provider>` job: the plan limits of the sign-in this
// computer's runs use when the account has no model secret for the provider.
// The server starts it in `local` mode, one process per provider
// (`apps/server/src/server/computer-usage.ts`), with the environment a run
// gets, so it finds the same sign-ins in the same order. The credentials stay
// in this process: it answers over its IPC channel with the finished usage,
// and an error says nothing about its cause, which could quote a sign-in file.
import type { ComputerUsageProviderId, ProviderUsage } from "@apex/protocol/model-usage";

import { claudePlanUsage, readClaudeUsage, readCodexUsage, readOpenCodeGoUsage } from "./model-usage.ts";

/** What the job sends its parent, once. */
export type ComputerUsageAnswer = {
  usage: ProviderUsage;
  /** Reading it cost a (one-token) model request, so it is worth keeping longer. */
  probed: boolean;
};

const source = "computer";
const env = (name: string) => process.env[name]?.trim() || undefined;
const answer = (usage: ProviderUsage, probed = false): ComputerUsageAnswer => ({ usage, probed });

const readers: Record<ComputerUsageProviderId, () => Promise<ComputerUsageAnswer>> = {
  async anthropic() {
    // The order Claude Code takes them in (`packages/agent-claude-sdk/src/credentials.ts`).
    const apiKey = env("ANTHROPIC_AUTH_TOKEN") ?? env("ANTHROPIC_API_KEY");
    if (apiKey) return answer((await readClaudeUsage({ apiKey }, { source })).usage);
    const oauthToken = env("CLAUDE_CODE_OAUTH_TOKEN");
    if (oauthToken) {
      // Mostly from `claude setup-token`, for which Claude Code reports no limits.
      const { usage, probed } = await readClaudeUsage({ oauthToken }, { source });
      return answer(usage, probed);
    }
    const { planUsage } = await import("@apex/agent-claude-sdk");
    return answer(claudePlanUsage(await planUsage()));
  },

  async openai() {
    const { chatGptSignIn, openAiKey } = await import("@apex/agent-codex");
    const apiKey = openAiKey();
    // Codex prefers this one to its auth.json, and the limits can't be read with it.
    if (!apiKey && env("CODEX_ACCESS_TOKEN")) {
      const message = "Codex runs use the CODEX_ACCESS_TOKEN in this computer's environment, whose limits can't be read.";
      return answer({ ...(await readCodexUsage(undefined, undefined, { source })), state: "error", message });
    }
    const signIn = apiKey ? undefined : await chatGptSignIn();
    return answer(await readCodexUsage(signIn?.json, apiKey, { source }));
  },

  async "opencode-go"() {
    const { openCodeGoKey } = await import("@apex/agent-pi");
    return answer(await readOpenCodeGoUsage(await openCodeGoKey(), { source }));
  },
};

/** Read the usage of `provider` and send it to the process that started this one. */
export async function runComputerUsage(provider: string | undefined): Promise<void> {
  const id = (Object.keys(readers) as ComputerUsageProviderId[]).find((known) => known === provider);
  if (!id || !process.send) throw new Error("Usage: model-usage <provider>, started with an IPC channel.");
  // The server is gone: nobody is waiting, and Claude Code ends with this process.
  process.once("disconnect", () => process.exit(1));
  let result: ComputerUsageAnswer;
  try {
    result = await readers[id]();
  } catch {
    throw new Error(`Reading the usage of ${id} failed.`);
  }
  await new Promise<void>((resolve, reject) => {
    process.send!(result, (err: Error | null) => (err ? reject(err) : resolve()));
  });
}
