import { useCallback, useState } from "react";

import { sessionsApi } from "@/lib/sessions/client";
import type { SessionRepository } from "@apex/protocol/git";

/** Opening and merging the pull requests of a session's repositories, from its panel. */
export function usePullRequests(
  sessionId: string | null,
  /** The repository changed. */
  onRepository: (repository: SessionRepository) => void
) {
  /** The repository whose pull-request request is in flight. */
  const [busy, setBusy] = useState<string | null>(null);
  /** What to say under each repository card, by repository id. */
  const [notes, setNotes] = useState<Record<string, { error?: string; info?: string }>>({});

  const act = useCallback(
    async (
      repositoryId: string,
      failure: string,
      request: (sessionId: string) => Promise<{ repository: SessionRepository; message?: string }>
    ) => {
      if (!sessionId || busy) return;
      const note = (value: { error?: string; info?: string }) =>
        setNotes((prev) => ({ ...prev, [repositoryId]: value }));
      setBusy(repositoryId);
      note({});
      try {
        const { repository, message } = await request(sessionId);
        onRepository(repository);
        if (message !== undefined) note({ info: message });
      } catch (err) {
        note({ error: err instanceof Error ? err.message : failure });
      } finally {
        setBusy(null);
      }
    },
    [busy, onRepository, sessionId]
  );

  return {
    busy,
    notes,
    /** Open the repository's pull request; its state arrives as events. */
    create: (repositoryId: string) =>
      void act(repositoryId, "Failed to open the pull request", async (id) => ({
        repository: await sessionsApi.createPullRequest(id, repositoryId),
      })),
    /**
     * Merge the repository's pull request. Conflicts don't fail: the server
     * starts a subagent that fixes them, and the note says so.
     */
    merge: (repositoryId: string) =>
      void act(repositoryId, "Failed to merge", (id) =>
        sessionsApi.mergePullRequest(id, repositoryId)
      ),
  };
}
