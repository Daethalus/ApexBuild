import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { agentsApi } from "@/lib/agents/client";
import { tasksApi } from "@/lib/tasks/client";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { AgentDefinition } from "@apex/protocol/agents";
import type {
  CreateTaskLabelRequest,
  TaskLabel,
  UpdateTaskLabelRequest,
} from "@apex/protocol/tasks";

/** Your agents in the workspace: the managers you start on tasks. Reloaded each time the page is shown. */
export function useAgents() {
  const workspace = useWorkspaceSlug();
  const [agents, setAgents] = useState<AgentDefinition[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    agentsApi.list(workspace).then(
      (list) => {
        if (!cancelled) setAgents(list);
      },
      () => {
        // Assignees then show as unknown; the rest of the page still works.
        if (!cancelled) setAgents((current) => current ?? []);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace]);
  const byId = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a])), [agents]);
  return { agents, byId };
}

/** Labels by name, ignoring case, the way the server lists them. */
const byName = (a: TaskLabel, b: TaskLabel) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/**
 * The workspace's task labels (docs/task-labels.md), reloaded each time the
 * page is shown, and the changes the label picker and "Manage labels" make.
 * Each change updates the list here, so every picker on the page sees it.
 */
export function useTaskLabels() {
  const workspace = useWorkspaceSlug();
  const [labels, setLabels] = useState<TaskLabel[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    tasksApi.labels(workspace).then(
      (list) => {
        if (!cancelled) setLabels(list);
      },
      () => {
        // Tasks then show no labels; the rest of the page still works.
        if (!cancelled) setLabels((current) => current ?? []);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace]);
  const byId = useMemo(() => new Map((labels ?? []).map((l) => [l.id, l])), [labels]);

  const create = useCallback(
    async (body: CreateTaskLabelRequest) => {
      const label = await tasksApi.createLabel(workspace, body);
      setLabels((current) => [...(current ?? []), label].sort(byName));
      return label;
    },
    [workspace]
  );
  const update = useCallback(
    async (id: string, body: UpdateTaskLabelRequest) => {
      const label = await tasksApi.updateLabel(workspace, id, body);
      setLabels((current) => (current ?? []).map((l) => (l.id === id ? label : l)).sort(byName));
      return label;
    },
    [workspace]
  );
  /** Delete a label; resolves to how many tasks had it. */
  const remove = useCallback(
    async (id: string) => {
      const count = await tasksApi.removeLabel(workspace, id);
      setLabels((current) => (current ?? []).filter((l) => l.id !== id));
      return count;
    },
    [workspace]
  );
  return { labels, byId, create, update, remove };
}

export type TaskLabelsApi = ReturnType<typeof useTaskLabels>;

function isTyping(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.closest("[role=menu],[role=dialog],[role=listbox]") !== null
  );
}

/** Run `handler` when `key` is pressed without modifiers, outside text fields and popups. */
export function useHotkey(key: string, handler: (event: KeyboardEvent) => void, enabled = true) {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== key || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.defaultPrevented || isTyping(event.target)) return;
      ref.current(event);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [key, enabled]);
}
