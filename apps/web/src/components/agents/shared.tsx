import { BotIcon, LoaderCircleIcon, TriangleAlertIcon, WorkflowIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { agentsApi } from "@/lib/agents/client";
import { cn } from "@/lib/utils";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type {
  AgentIssue,
  WorkspaceAgentRole,
  ModelDiscovery,
  RuntimeChoice,
  RuntimeInfo,
  RuntimeModel,
  RuntimeThinking,
} from "@apex/protocol/agents";
import { endpointName, parseEndpointModelId } from "@apex/protocol/model-endpoints";
import { MODEL_PROVIDERS } from "@apex/protocol/model-secrets";

export const roleMeta: Record<
  WorkspaceAgentRole,
  { label: string; plural: string; icon: typeof BotIcon; summary: string }
> = {
  manager: {
    label: "Manager",
    plural: "Managers",
    icon: WorkflowIcon,
    summary: "Talks to the user in sessions and coordinates the work.",
  },
  worker: {
    label: "Worker",
    plural: "Workers",
    icon: BotIcon,
    summary: "Takes on tasks handed out by managers. Not selectable in sessions.",
  },
};

export const chainPosition = (index: number) => (index === 0 ? "Primary" : `Fallback ${index}`);

/** How often a model check in progress is polled. */
const CHECK_POLL_MS = 2_000;

const checking = (check: ModelDiscovery | null) =>
  check?.status === "queued" || check?.status === "running";

/**
 * The runtime catalog, loaded once per mount and refreshed as workers report.
 * `null` while loading.
 *
 * On mount it also asks for a model check, which the backend queues only when
 * the catalog needs one (a runtime never reported, or its last report is
 * old). `discovery` is that check while it runs, and how it ended once this
 * mount saw it end; the catalog reloads then. Otherwise it is `null`.
 */
export function useRuntimes() {
  const workspace = useWorkspaceSlug();
  const [runtimes, setRuntimes] = useState<RuntimeInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<ModelDiscovery | null>(null);
  useEffect(() => {
    let cancelled = false;
    let poll: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      agentsApi.runtimes().then(
        (list) => {
          if (cancelled) return;
          setRuntimes(list);
          setError(null);
        },
        (err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load runtimes");
        }
      );
    };
    /** Show a check while it runs, and its outcome only if it ran while mounted. */
    const follow = (check: ModelDiscovery | null, watched: boolean) => {
      if (cancelled) return;
      if (!checking(check)) {
        setDiscovery(watched ? check : null);
        if (watched) load();
        return;
      }
      setDiscovery(check);
      poll = setTimeout(() => {
        agentsApi.discovery(workspace).then(
          (next) => follow(next, true),
          // Keep polling through a failed request.
          () => follow(check, true)
        );
      }, CHECK_POLL_MS);
    };
    load();
    // The pickers work without a check, so a failed request is ignored.
    agentsApi.checkModels(workspace).then(
      (check) => follow(check, false),
      () => {}
    );
    // Workers re-report their models every minute; keep the pickers in step.
    const timer = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      clearTimeout(poll);
    };
  }, [workspace]);
  return { runtimes, error, discovery };
}

/** The model check `useRuntimes` follows, for a page with model pickers. */
export function ModelCheckNote({ discovery }: { discovery: ModelDiscovery | null }) {
  if (checking(discovery)) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground text-xs">
        <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" />
        Checking which models the workers&apos; sandboxes offer. The lists update when it&apos;s done.
      </p>
    );
  }
  if (discovery?.status !== "failed") return null;
  return (
    <p className="flex gap-2 rounded-md bg-amber-500/10 px-2 py-1.5 text-amber-700 text-xs dark:text-amber-400">
      <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
      <span>
        The model check failed{discovery.error ? `: ${discovery.error}` : "."} The model lists may be
        out of date.
      </span>
    </p>
  );
}

/**
 * Display names for one chain entry; falls back to the raw ids for entries the
 * catalog lacks. `level` is `null` when the entry uses the runtime's default.
 */
export function describeChoice(choice: RuntimeChoice, runtimes: RuntimeInfo[] | null) {
  const runtime = runtimes?.find((r) => r.id === choice.runtime);
  const model = runtime?.models.find((m) => m.id === choice.model);
  return {
    runtime: runtime?.name ?? choice.runtime,
    model: model?.name ?? parseEndpointModelId(choice.model)?.model ?? choice.model,
    level: choice.thinking ? levelLabel(choice.thinking, model?.thinking?.kind) : null,
    known: !runtimes || Boolean(model),
  };
}

export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Display names of the providers runtimes report (`RuntimeModel.provider`):
 * those model secrets configure, then other providers Pi can reach with a
 * runner's own credentials. An endpoint of the user's is shown by its address,
 * any other id title-cased.
 */
const PROVIDER_NAMES: Record<string, string> = {
  ...Object.fromEntries(MODEL_PROVIDERS.map((provider) => [provider.id, provider.name])),
  opencode: "OpenCode Zen",
  "openai-codex": "ChatGPT",
  "amazon-bedrock": "Amazon Bedrock",
  azure: "Azure OpenAI",
  "github-copilot": "GitHub Copilot",
  google: "Google",
  "google-vertex": "Google Vertex AI",
  deepseek: "DeepSeek",
  moonshotai: "Moonshot AI",
  minimax: "MiniMax",
  mistral: "Mistral",
  openrouter: "OpenRouter",
  xai: "xAI",
  zai: "Z.ai",
};

/**
 * The provider of a model reported without one (a test runtime). Not `""`:
 * Base UI shows a select's placeholder for that.
 */
const NO_PROVIDER = "__none__";

/** The provider serving a model, as a select value. */
export const providerOf = (model: RuntimeModel) => model.provider || NO_PROVIDER;

/** A provider's display name. */
export const providerName = (id: string) =>
  id === NO_PROVIDER ? "Other" : (PROVIDER_NAMES[id] ?? endpointName(id) ?? id.split("-").map(capitalize).join(" "));

/**
 * The providers a runtime's models come from: the ones the workers have
 * credentials for, as they reported them. Sorted by display name.
 */
export function modelProviders(models: readonly RuntimeModel[]) {
  return [...new Set(models.map(providerOf))]
    .map((id) => ({ id, name: providerName(id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** "effort level" or "thinking level", as the model's runtime calls it. */
export const levelNoun = (thinking: RuntimeThinking | undefined) =>
  thinking?.kind === "effort" ? "effort level" : "thinking level";

const LEVEL_NAMES: Record<string, string> = { xhigh: "extra high" };

/**
 * A thinking or effort level for display, e.g. "high effort", "medium
 * thinking", "thinking off". Just the level when the kind is unknown.
 */
export function levelLabel(level: string, kind: RuntimeThinking["kind"] | undefined) {
  const name = LEVEL_NAMES[level] ?? level;
  if (!kind) return name;
  return level === "off" ? `${kind} off` : `${name} ${kind}`;
}

/** The picker's "no level configured" entry, e.g. "Default (medium thinking)". */
export function defaultLevelLabel(thinking: RuntimeThinking | undefined) {
  if (!thinking) return "Default";
  return thinking.defaultLevel
    ? `Default (${levelLabel(thinking.defaultLevel, thinking.kind)})`
    : `Default ${thinking.kind}`;
}

export function IssueList({ issues, className }: { issues: AgentIssue[]; className?: string }) {
  if (!issues.length) return null;
  return (
    <ul className={cn("space-y-1", className)}>
      {issues.map((issue) => (
        <li
          className={cn(
            "flex gap-2 rounded-md px-2 py-1.5 text-xs",
            issue.level === "error"
              ? "bg-destructive/10 text-destructive"
              : "bg-amber-500/10 text-amber-700 dark:text-amber-400"
          )}
          key={issue.message}
        >
          <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
          <span>{issue.message}</span>
        </li>
      ))}
    </ul>
  );
}
