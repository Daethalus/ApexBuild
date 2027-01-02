import { CheckIcon, ServerIcon, TriangleAlertIcon, WorkflowIcon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  ModelSelector,
  ModelSelectorContent,
  ModelSelectorEmpty,
  ModelSelectorGroup,
  ModelSelectorInput,
  ModelSelectorItem,
  ModelSelectorList,
  ModelSelectorName,
  ModelSelectorSeparator,
  ModelSelectorTrigger,
} from "@/components/ai-elements/model-selector";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { Badge } from "@/components/ui/badge";
import { agentsApi } from "@/lib/agents/client";
import { useRouter } from "@/lib/navigation";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { AgentDefinition } from "@apex/protocol/agents";

import { AgentModelLogo } from "../agents/model-icon";

/** An agent whose configuration leaves it unable to run. */
const cannotRun = (agent: AgentDefinition) => agent.issues.some((i) => i.level === "error");

/**
 * The manager a message goes to, by the same rule the server applies: the
 * chosen one if it can run, else the default, else any that can.
 */
export const runnableAgent = (managers: AgentDefinition[], chosen: string | null) =>
  managers.find((a) => a.id === chosen && !cannotRun(a)) ??
  managers.find((a) => a.isDefault && !cannotRun(a)) ??
  managers.find((a) => !cannotRun(a));

/** The agent's first model, e.g. "Claude Opus 5.5" (its id if unknown). */
const firstModel = (agent: AgentDefinition, names: Map<string, string>) => {
  const first = agent.runtimes[0];
  return first ? (names.get(`${first.runtime}/${first.model}`) ?? first.model) : "";
};

/** Model names by `runtime/model`, for showing what each manager runs on. */
function useModelNames() {
  const [names, setNames] = useState(new Map<string, string>());
  useEffect(() => {
    let cancelled = false;
    agentsApi.runtimes().then(
      (runtimes) => {
        if (cancelled) return;
        setNames(new Map(runtimes.flatMap((r) => r.models.map((m) => [`${r.id}/${m.id}`, m.name]))));
      },
      () => {} // Names are cosmetic: fall back to model ids.
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return names;
}

/** The composer's choice of the manager agent that replies. */
export function AgentSelect({
  managers,
  agent,
  onSelect,
  disabled = false,
}: {
  /** The workspace's; `null` while they load. */
  managers: AgentDefinition[] | null;
  /** The one that replies; without an `id` it isn't one of `managers`. */
  agent: (Pick<AgentDefinition, "name" | "runtimes"> & { id?: string }) | undefined;
  onSelect: (agentId: string) => void;
  disabled?: boolean;
}) {
  const router = useRouter();
  const workspace = useWorkspaceSlug();
  const modelNames = useModelNames();
  const [open, setOpen] = useState(false);

  return (
    <ModelSelector onOpenChange={setOpen} open={open}>
      <ModelSelectorTrigger
        disabled={disabled || !managers}
        render={<PromptInputButton className="min-w-0 shrink" size="sm" tooltip="Manager agent" />}
      >
        <AgentModelLogo
          agent={agent}
          className="size-4"
          fallback={<WorkflowIcon className="size-4" />}
        />
        <ModelSelectorName>
          {agent?.name ?? (managers ? "No manager agent" : "Loading agents…")}
        </ModelSelectorName>
      </ModelSelectorTrigger>
      <ModelSelectorContent className="sm:max-w-lg" title="Select a manager agent">
        <ModelSelectorInput placeholder="Search agents..." />
        <ModelSelectorList>
          <ModelSelectorEmpty>No manager agents found.</ModelSelectorEmpty>
          <ModelSelectorGroup heading="Manager agents">
            {managers?.map((m) => {
              const broken = cannotRun(m);
              return (
                <ModelSelectorItem
                  disabled={broken}
                  key={m.id}
                  keywords={[m.description]}
                  onSelect={() => {
                    onSelect(m.id);
                    setOpen(false);
                  }}
                  value={`${m.name} ${m.id}`}
                >
                  {broken ? (
                    <TriangleAlertIcon className="size-4 text-destructive" />
                  ) : (
                    <AgentModelLogo
                      agent={m}
                      className="size-4"
                      fallback={<WorkflowIcon className="size-4 text-muted-foreground" />}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <ModelSelectorName className="flex-none">{m.name}</ModelSelectorName>
                      {m.isDefault && <Badge variant="secondary">Default</Badge>}
                    </div>
                    <p className="truncate text-muted-foreground text-xs">
                      {broken
                        ? "Can't run: fix its models in Agents"
                        : m.description || firstModel(m, modelNames)}
                    </p>
                  </div>
                  {!broken && (
                    <span className="hidden shrink-0 text-muted-foreground text-xs sm:inline">
                      {firstModel(m, modelNames)}
                      {m.runtimes.length > 1 && ` +${m.runtimes.length - 1}`}
                    </span>
                  )}
                  {m.id === agent?.id && <CheckIcon className="size-4 shrink-0" />}
                </ModelSelectorItem>
              );
            })}
          </ModelSelectorGroup>
          <ModelSelectorSeparator />
          <ModelSelectorGroup>
            <ModelSelectorItem
              onSelect={() => {
                setOpen(false);
                router.push(workspaceHref(workspace, "/agents"));
              }}
              value="manage agents"
            >
              <ServerIcon className="size-4 text-muted-foreground" />
              <ModelSelectorName>Manage agents</ModelSelectorName>
            </ModelSelectorItem>
          </ModelSelectorGroup>
        </ModelSelectorList>
      </ModelSelectorContent>
    </ModelSelector>
  );
}
