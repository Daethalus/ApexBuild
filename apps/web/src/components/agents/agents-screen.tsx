import { PlusIcon, RefreshCwIcon } from "lucide-react";
import Link from "@/lib/link";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { agentsApi } from "@/lib/agents/client";
import { useAppMode } from "@/lib/app-mode";
import { cn } from "@/lib/utils";
import { useLocalRuntime } from "@/lib/workers/use-workers";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { AgentDefinition, RuntimeInfo, WorkspaceAgentRole } from "@apex/protocol/agents";

import { PageHeader } from "../page-header";
import { agentCompany } from "./model-icon";
import { chainPosition, describeChoice, IssueList, roleMeta, useRuntimes } from "./shared";

/**
 * The signed-in member's agents (docs/user-ownership.md): every member has
 * their own, sees and edits only theirs, and they run with their own model
 * secrets.
 */
export function AgentsScreen() {
  const workspace = useWorkspaceSlug();
  const canManage = true;
  const [agents, setAgents] = useState<AgentDefinition[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { runtimes } = useRuntimes();
  const local = useAppMode() === "local";
  /** Full access counts only for agents that run directly on the user's computer. */
  const fullAccess = useLocalRuntime() !== "container" && local;

  /** Bumped to retry after a failed load. */
  const [reloadKey, setReloadKey] = useState(0);

  // Runs again whenever the page is shown, so edits made elsewhere show up.
  useEffect(() => {
    let cancelled = false;
    agentsApi.list(workspace).then(
      (list) => {
        if (cancelled) return;
        setAgents(list);
        setError(null);
      },
      (err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load agents");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [reloadKey, workspace]);

  const retry = () => {
    setError(null);
    setReloadKey((k) => k + 1);
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="Agents">
        {canManage && (
          <Link
            className={buttonVariants({ size: "sm" })}
            href={workspaceHref(workspace, "/agents/new")}
          >
            <PlusIcon />
            New agent
          </Link>
        )}
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl space-y-8 px-4 py-6">
          <p className="max-w-2xl text-muted-foreground text-sm">
            Agents are reusable worker configurations: optional instructions, plus the runtime and
            model they run on, with fallbacks for when one can&apos;t run. Sessions talk to a manager;
            workers are the agents managers hand work to. These are yours: each member of the
            workspace has their own, and they run with your{" "}
            <Link className="underline underline-offset-4" href="/settings/model-secrets">
              model secrets
            </Link>
            .
          </p>

          {error && (
            <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <span className="text-destructive">Couldn&apos;t load the agents: {error}</span>
              <Button className="ml-auto" onClick={retry} size="sm" variant="outline">
                <RefreshCwIcon />
                Retry
              </Button>
            </div>
          )}
          {!agents && !error && <p className="text-muted-foreground text-sm">Loading agents…</p>}

          {agents &&
            (["manager", "worker"] as const).map((role) => (
              <RoleSection
                agents={agents.filter((a) => a.role === role)}
                canManage={canManage}
                key={role}
                fullAccess={fullAccess}
                role={role}
                runtimes={runtimes}
              />
            ))}
        </div>
      </div>
    </main>
  );
}

function RoleSection({
  fullAccess,
  role,
  agents,
  runtimes,
  canManage,
}: {
  /** Whether full access means something here. */
  fullAccess: boolean;
  role: WorkspaceAgentRole;
  agents: AgentDefinition[];
  runtimes: RuntimeInfo[] | null;
  canManage: boolean;
}) {
  const workspace = useWorkspaceSlug();
  const meta = roleMeta[role];
  return (
    <section aria-labelledby={`agents-${role}`} className="space-y-3">
      <div>
        <h2 className="flex items-center gap-2 font-medium text-sm" id={`agents-${role}`}>
          {meta.plural}
          <span className="text-muted-foreground tabular-nums">{agents.length}</span>
        </h2>
        <p className="text-muted-foreground text-xs">{meta.summary}</p>
      </div>
      {agents.length ? (
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {agents.map((agent) => (
            <li key={agent.id}>
              <AgentCard
                agent={agent}
                canManage={canManage}
                fullAccess={fullAccess}
                runtimes={runtimes}
              />
            </li>
          ))}
        </ul>
      ) : (
        <div className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
          {role === "manager"
            ? "No manager agents. Sessions need one to reply."
            : "No worker agents yet."}{" "}
          {canManage && (
            <Link
              className="font-medium text-foreground underline-offset-4 hover:underline"
              href={workspaceHref(workspace, "/agents/new")}
            >
              Create one
            </Link>
          )}

        </div>
      )}
    </section>
  );
}

function AgentCard({
  agent,
  fullAccess,
  runtimes,
  canManage,
}: {
  agent: AgentDefinition;
  fullAccess: boolean;
  runtimes: RuntimeInfo[] | null;
  canManage: boolean;
}) {
  const workspace = useWorkspaceSlug();
  const Icon = roleMeta[agent.role].icon;
  const company = agentCompany(agent);
  const content = (
    <>
      <div className="flex items-start gap-3">
        {/* The model company says more about an agent than its role, which the
            section it is listed under already gives. */}
        <div
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-lg",
            company
              ? company.tint
              : agent.role === "manager"
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground"
          )}
          title={company ? `Runs on ${company.name} models` : undefined}
        >
          {company ? (
            <company.Logo className={cn("size-5", company.color)} />
          ) : (
            <Icon className="size-4" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="truncate font-medium text-sm">{agent.name}</p>
            {agent.isDefault && <Badge variant="secondary">Default</Badge>}
            {fullAccess && agent.fullAccess && (
              <Badge
                className="bg-sky-500/10 text-sky-700 dark:text-sky-400"
                title="It can read, change and delete anything you can on this computer."
                variant="secondary"
              >
                Full access
              </Badge>
            )}
          </div>
          <p className="line-clamp-2 text-muted-foreground text-xs">
            {agent.description || "No description."}
          </p>
        </div>
      </div>

      <ol aria-label="Runtimes, in fallback order" className="space-y-1">
        {agent.runtimes.map((choice, i) => {
          const { runtime, model, level, known } = describeChoice(choice, runtimes);
          return (
            <li className="flex items-baseline gap-2 text-xs" key={`${choice.runtime}/${choice.model}`}>
              <span className="w-16 shrink-0 font-medium text-[10px] text-muted-foreground uppercase tracking-wide">
                {chainPosition(i)}
              </span>
              <span className={cn("truncate", !known && "text-muted-foreground line-through")}>
                {model}
                {level && <span className="text-muted-foreground"> · {level}</span>}
                <span className="text-muted-foreground"> · {runtime}</span>
              </span>
            </li>
          );
        })}
      </ol>

      <IssueList className="mt-auto" issues={agent.issues} />
    </>
  );
  const className = "flex h-full flex-col gap-3 rounded-xl border bg-card p-4";
  return canManage ? (
    <Link
      className={cn(
        className,
        "transition-colors hover:border-foreground/20 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      )}
      href={workspaceHref(workspace, `/agents/${agent.id}`)}
    >
      {content}
    </Link>
  ) : (
    <div className={className}>{content}</div>
  );
}
