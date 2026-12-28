import {
  ArrowDownIcon,
  ArrowUpIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { type FormEvent, type ReactNode, useEffect, useLayoutEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ApiError } from "@/lib/api-client";
import { agentsApi } from "@/lib/agents/client";
import { useAppMode } from "@/lib/app-mode";
import { cn } from "@/lib/utils";
import { useLocalRuntime } from "@/lib/workers/use-workers";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import {
  AGENT_LIMITS,
  type AgentDefinition,
  type WorkspaceAgentRole,
  type CreateAgentRequest,
  type RuntimeInfo,
  type RuntimeModel,
} from "@apex/protocol/agents";

import { PageHeader } from "../page-header";
import {
  capitalize,
  chainPosition,
  defaultLevelLabel,
  IssueList,
  levelLabel,
  levelNoun,
  ModelCheckNote,
  modelProviders,
  providerOf,
  roleMeta,
  useRuntimes,
} from "./shared";

/** `thinking` absent: the runtime's default level. */
type ChainRow = { key: string; runtime: string; model: string; thinking?: string };

/**
 * Select value for "no level configured". Not `""`: Base UI shows the
 * placeholder for that. No runtime reports a level by this name.
 */
const DEFAULT_LEVEL = "__default__";

type Draft = {
  name: string;
  description: string;
  role: WorkspaceAgentRole;
  instructions: string;
  runtimes: ChainRow[];
  isDefault: boolean;
  fullAccess: boolean;
};

const rowKey = () => crypto.randomUUID();

/** A new agent's form: the catalog's first runtime and model. Same keys on every call. */
const emptyDraft = (catalog: RuntimeInfo[]): Draft => {
  const runtime = catalog[0];
  return {
    name: "",
    description: "",
    role: "manager",
    instructions: "",
    runtimes: runtime ? [{ key: "row-0", runtime: runtime.id, model: runtime.models[0]?.id ?? "" }] : [],
    isDefault: false,
    fullAccess: false,
  };
};

const draftOf = (agent: AgentDefinition): Draft => ({
  name: agent.name,
  description: agent.description,
  role: agent.role,
  instructions: agent.instructions,
  runtimes: agent.runtimes.map((r) => ({ key: rowKey(), ...r })),
  isDefault: agent.isDefault,
  fullAccess: agent.fullAccess,
});

type LoadState = "loading" | "ready" | "not-found" | "error";

/** Create (`agentId` null) or edit an agent. */
export function AgentEditor({ agentId }: { agentId: string | null }) {
  const workspace = useWorkspaceSlug();
  const router = useRouter();
  /** Full access is to the user's own computer, so only the desktop app has it. */
  const local = useAppMode() === "local";
  /** In a container an agent has every tool, and nothing of the computer to be given. */
  const contained = useLocalRuntime() === "container";
  const { runtimes: catalog, error: catalogError, discovery } = useRuntimes();
  const [agent, setAgent] = useState<AgentDefinition | null>(null);
  /** The form; `null` until edited (create) or loaded (edit). */
  const [edited, setDraft] = useState<Draft | null>(null);
  const base = !agentId && catalog ? emptyDraft(catalog) : null;
  const draft = edited ?? base;
  const [loadState, setLoadState] = useState<LoadState>(agentId ? "loading" : "ready");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  /** Show field errors only after a first save attempt. */
  const [submitted, setSubmitted] = useState(false);

  // Edit: (re)load the agent every time the page is shown, so it never shows
  // a stale copy after an agent changed elsewhere.
  useEffect(() => {
    if (!agentId) return;
    let cancelled = false;
    agentsApi.get(workspace, agentId).then(
      (loaded) => {
        if (cancelled) return;
        setAgent(loaded);
        setDraft(draftOf(loaded));
        setLoadState("ready");
      },
      (err) => {
        if (cancelled) return;
        setLoadState(err instanceof ApiError && err.status === 404 ? "not-found" : "error");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [agentId, workspace]);

  // The router (`@/router/keep-alive`) hides pages instead of unmounting them, so
  // "New agent" would show the last agent's form when visited again. Reset it
  // when it is hidden.
  useLayoutEffect(() => {
    if (agentId) return;
    return () => {
      setDraft(null);
      setSubmitted(false);
      setFormError(null);
      setSaving(false);
    };
  }, [agentId]);

  /** Change the form, starting from the new agent's defaults if untouched. */
  const edit = (change: (d: Draft) => Draft) =>
    setDraft((d) => {
      const current = d ?? base;
      return current && change(current);
    });
  const update = (patch: Partial<Draft>) => edit((d) => ({ ...d, ...patch }));
  const updateRow = (key: string, patch: Partial<ChainRow>) =>
    edit((d) => ({
      ...d,
      runtimes: d.runtimes.map((r) => (r.key === key ? { ...r, ...patch } : r)),
    }));
  const moveRow = (index: number, by: -1 | 1) =>
    edit((d) => {
      const rows = d.runtimes.slice();
      const [row] = rows.splice(index, 1);
      rows.splice(index + by, 0, row);
      return { ...d, runtimes: rows };
    });
  const removeRow = (key: string) =>
    edit((d) => ({ ...d, runtimes: d.runtimes.filter((r) => r.key !== key) }));
  const addRow = () =>
    edit((d) => {
      if (!catalog?.length) return d;
      // Suggest the first runtime and model not in the chain yet.
      const used = new Set(d.runtimes.map((r) => `${r.runtime}/${r.model}`));
      const next =
        catalog
          .flatMap((r) => r.models.map((m) => ({ runtime: r.id, model: m.id })))
          .find((c) => !used.has(`${c.runtime}/${c.model}`)) ?? {
          runtime: catalog[0].id,
          model: catalog[0].models[0]?.id ?? "",
        };
      return { ...d, runtimes: [...d.runtimes, { key: rowKey(), ...next }] };
    });

  const rowProblems = draft ? chainProblems(draft.runtimes, catalog) : new Map<string, string>();
  const nameError = draft && !draft.name.trim() ? "Give the agent a name." : null;
  const chainError = draft && !draft.runtimes.length ? "Add at least one runtime." : null;
  const invalid = Boolean(nameError || chainError || rowProblems.size);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft || saving) return;
    setSubmitted(true);
    setFormError(null);
    if (invalid) return;
    const body: CreateAgentRequest = {
      name: draft.name,
      description: draft.description,
      role: draft.role,
      instructions: draft.instructions,
      runtimes: draft.runtimes.map(({ runtime, model, thinking }) => ({
        runtime,
        model,
        ...(thinking && { thinking }),
      })),
      isDefault: draft.role === "manager" && draft.isDefault,
      ...(local && { fullAccess: draft.fullAccess }),
    };
    setSaving(true);
    try {
      if (agentId) await agentsApi.update(workspace, agentId, body);
      else await agentsApi.create(workspace, body);
      router.push(workspaceHref(workspace, "/agents"));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save the agent");
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!agentId) return;
    setDeleting(true);
    try {
      await agentsApi.remove(workspace, agentId);
      setConfirmDelete(false);
      router.push(workspaceHref(workspace, "/agents"));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to delete the agent");
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  const heading = agentId ? (agent?.name ?? "Agent") : "New agent";
  const title = (
    <>
      <Link
        className="text-muted-foreground hover:text-foreground"
        href={workspaceHref(workspace, "/agents")}
      >
        Agents
      </Link>
      <span className="mx-1.5 text-muted-foreground">/</span>
      {heading}
    </>
  );

  if (loadState === "not-found" || loadState === "error") {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <PageHeader tabTitle={heading} title={title} />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="font-medium">
            {loadState === "not-found" ? "Agent not found" : "Couldn't load this agent"}
          </p>
          <p className="text-muted-foreground text-sm">
            {loadState === "not-found"
              ? "It may have been deleted."
              : "Check that the API is reachable and try again."}
          </p>
          <Link
            className={buttonVariants({ variant: "outline" })}
            href={workspaceHref(workspace, "/agents")}
          >
            Back to Agents
          </Link>
        </div>
      </main>
    );
  }

  const wasDefault = Boolean(agent?.isDefault);

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader tabTitle={heading} title={title}>
        {agent && (
          <Dialog onOpenChange={setConfirmDelete} open={confirmDelete}>
            <DialogTrigger render={<Button size="sm" variant="ghost" />}>
              <Trash2Icon />
              Delete
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Delete “{agent.name}”?</DialogTitle>
                <DialogDescription>
                  Sessions that used it switch to the default manager on their next reply.
                  Replies already in progress finish with this configuration.
                  {wasDefault && " Another manager becomes the default."}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
                <Button disabled={deleting} onClick={remove} variant="destructive">
                  {deleting ? "Deleting…" : "Delete agent"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {!draft ? (
          <p className="mx-auto max-w-5xl px-4 py-6 text-muted-foreground text-sm">
            {catalogError ? `Couldn't load the runtimes: ${catalogError}` : "Loading…"}
          </p>
        ) : (
          <form className="mx-auto w-full max-w-5xl space-y-8 px-4 py-6" noValidate onSubmit={save}>
            {agent && <IssueList issues={agent.issues} />}

            <FormSection title="Identity">
              <Field
                error={submitted ? nameError : null}
                htmlFor="agent-name"
                label="Name"
              >
                <Input
                  aria-invalid={submitted && !!nameError}
                  autoFocus={!agentId}
                  id="agent-name"
                  maxLength={AGENT_LIMITS.name}
                  onChange={(e) => update({ name: e.currentTarget.value })}
                  placeholder="e.g. Research lead"
                  value={draft.name}
                />
              </Field>
              <Field
                hint="Shown in the session's agent picker."
                htmlFor="agent-description"
                label="Description"
                optional
              >
                <Input
                  id="agent-description"
                  maxLength={AGENT_LIMITS.description}
                  onChange={(e) => update({ description: e.currentTarget.value })}
                  placeholder="What is this agent for?"
                  value={draft.description}
                />
              </Field>
              <fieldset className="space-y-1.5">
                <legend className="mb-1.5 font-medium text-sm">Role</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(["manager", "worker"] as const).map((role) => {
                    const meta = roleMeta[role];
                    const Icon = meta.icon;
                    const selected = draft.role === role;
                    return (
                      <label
                        className={cn(
                          "flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50",
                          selected ? "border-primary bg-primary/5" : "hover:bg-muted/50"
                        )}
                        key={role}
                      >
                        <input
                          checked={selected}
                          className="sr-only"
                          name="agent-role"
                          onChange={() => update({ role })}
                          type="radio"
                          value={role}
                        />
                        <Icon
                          className={cn(
                            "mt-0.5 size-4 shrink-0",
                            selected ? "text-primary" : "text-muted-foreground"
                          )}
                        />
                        <span>
                          <span className="block font-medium text-sm">{meta.label}</span>
                          <span className="block text-muted-foreground text-xs">{meta.summary}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
                {wasDefault && draft.role === "worker" && (
                  <p className="text-amber-700 text-xs dark:text-amber-400">
                    This is the default manager. As a worker, the default moves to the oldest other
                    manager.
                  </p>
                )}
              </fieldset>
            </FormSection>

            <FormSection
              description="The agent's system prompt: who it is, what it does and how. Leave it empty to run the model as it is. Either way, ApexBuild adds how the chat works (Markdown rendering, conversation history, the sandbox and its tools)."
              optional
              title="Instructions"
            >
              <Field htmlFor="agent-instructions" label="Instructions" optional srOnlyLabel>
                <Textarea
                  className="max-h-[60vh] min-h-48 font-mono text-[13px] leading-relaxed"
                  id="agent-instructions"
                  maxLength={AGENT_LIMITS.instructions}
                  onChange={(e) => update({ instructions: e.currentTarget.value })}
                  placeholder="You are a meticulous research lead. Break questions down, cite sources, …"
                  value={draft.instructions}
                />
                <p className="text-right text-muted-foreground text-xs tabular-nums">
                  {draft.instructions.length.toLocaleString()} /{" "}
                  {AGENT_LIMITS.instructions.toLocaleString()}
                </p>
              </Field>
            </FormSection>

            <FormSection
              description="The runtime is the agent implementation the worker runs. Runtimes are tried in order: when one can't start or fails before writing any of the reply, the next one takes over."
              title="Runtimes"
            >
              <ModelCheckNote discovery={discovery} />
              <ol className="space-y-2">
                {draft.runtimes.map((row, i) => (
                  <RuntimeRow
                    canMoveDown={i < draft.runtimes.length - 1}
                    canMoveUp={i > 0}
                    canRemove={draft.runtimes.length > 1}
                    catalog={catalog}
                    index={i}
                    key={row.key}
                    onChange={(patch) => updateRow(row.key, patch)}
                    onMove={(by) => moveRow(i, by)}
                    onRemove={() => removeRow(row.key)}
                    problem={rowProblems.get(row.key)}
                    row={row}
                  />
                ))}
              </ol>
              {submitted && chainError && <p className="text-destructive text-xs">{chainError}</p>}
              <Button
                disabled={!catalog?.length || draft.runtimes.length >= AGENT_LIMITS.runtimes}
                onClick={addRow}
                size="sm"
                type="button"
                variant="outline"
              >
                <PlusIcon />
                Add fallback
              </Button>
            </FormSection>

            {local && (
              <FormSection
                description={
                  contained ? (
                    <>
                      Agents run in containers now, where each has every tool and can&apos;t open your
                      files. What you choose here counts only when they run directly on this computer.{" "}
                      <Link className="underline underline-offset-2" href="/settings/workers">
                        Change how agents run
                      </Link>
                    </>
                  ) : (
                    "What this agent's runs may touch on this computer."
                  )
                }
                title="Execution"
              >
                <label className="flex cursor-pointer gap-3 rounded-lg border p-3 hover:bg-muted/50">
                  <input
                    checked={draft.fullAccess}
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                    onChange={(e) => update({ fullAccess: e.currentTarget.checked })}
                    type="checkbox"
                  />
                  <span>
                    <span className="flex items-center gap-2 font-medium text-sm">
                      Full access to this computer
                      {draft.fullAccess && !contained && <Badge variant="secondary">Full access</Badge>}
                    </span>
                    <span className="block text-muted-foreground text-xs">
                      {contained && "Has no effect while agents run in containers. Without them: "}
                      {draft.fullAccess
                        ? "This agent can read, change and delete anything you can, use your network, and read ApexBuild's own database and keys. Nothing asks you first and nothing can be undone automatically. Use it for agents and tasks you trust. Others can use its access by starting it: other agents that may delegate to this one, the director, workflows, API keys, MCP clients, and ApexBuild when it fixes merge conflicts by itself, which it gives to your oldest worker. Only you can change an agent with full access. Uncheck to keep it in its own working folder again, from its next run."
                        : "This agent works only in its own working folder. Some tools, such as the shell, may be missing, and some runtimes may refuse to run. Check to let it read, change and delete anything you can, use your network, and read ApexBuild's own database and keys. Do that for agents and tasks you trust: whoever may start this agent can then use its access, such as other agents that may delegate to it, the director, and ApexBuild when it fixes merge conflicts by itself, which it gives to your oldest worker."}
                    </span>
                  </span>
                </label>
              </FormSection>
            )}

            {draft.role === "manager" && (
              <FormSection title="Sessions">
                <label
                  className={cn(
                    "flex gap-3 rounded-lg border p-3",
                    wasDefault ? "cursor-default" : "cursor-pointer hover:bg-muted/50"
                  )}
                >
                  <input
                    checked={draft.isDefault}
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                    disabled={wasDefault}
                    onChange={(e) => update({ isDefault: e.currentTarget.checked })}
                    type="checkbox"
                  />
                  <span>
                    <span className="flex items-center gap-2 font-medium text-sm">
                      Default manager
                      {wasDefault && <Badge variant="secondary">Current</Badge>}
                    </span>
                    <span className="block text-muted-foreground text-xs">
                      {wasDefault
                        ? "New sessions start with this agent. To change that, make another manager the default."
                        : "New sessions start with this agent, and sessions whose agent was deleted switch to it."}
                    </span>
                  </span>
                </label>
              </FormSection>
            )}

            {formError && (
              <p className="rounded-lg bg-destructive/10 px-3 py-2 text-destructive text-sm" role="alert">
                {formError}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 border-t pt-4">
              {submitted && invalid && (
                <p className="mr-auto text-destructive text-xs">Fix the highlighted fields first.</p>
              )}
              <Link
                className={buttonVariants({ variant: "ghost" })}
                href={workspaceHref(workspace, "/agents")}
              >
                Cancel
              </Link>
              <Button disabled={saving} type="submit">
                {saving ? "Saving…" : agentId ? "Save changes" : "Create agent"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}

/**
 * Per-row problems: a runtime, model or level the catalog lacks, or a
 * repeated entry.
 */
function chainProblems(rows: ChainRow[], catalog: RuntimeInfo[] | null) {
  const problems = new Map<string, string>();
  const seen = new Set<string>();
  for (const row of rows) {
    const runtime = catalog?.find((r) => r.id === row.runtime);
    const model = runtime?.models.find((m) => m.id === row.model);
    const id = `${row.runtime}/${row.model}`;
    if (catalog && !runtime) problems.set(row.key, `Runtime "${row.runtime}" is no longer available.`);
    else if (runtime && !model) {
      problems.set(row.key, `${runtime.name} no longer offers "${row.model}". Pick another model.`);
    } else if (model && row.thinking && !model.thinking?.levels.includes(row.thinking)) {
      problems.set(
        row.key,
        `${model.name} no longer offers the "${row.thinking}" ${levelNoun(model.thinking)}. Pick another level.`
      );
    } else if (seen.has(id)) problems.set(row.key, "Same runtime and model as an earlier entry.");
    seen.add(id);
  }
  return problems;
}

function RuntimeRow({
  row,
  index,
  catalog: latest,
  problem,
  canMoveUp,
  canMoveDown,
  canRemove,
  onChange,
  onMove,
  onRemove,
}: {
  row: ChainRow;
  index: number;
  catalog: RuntimeInfo[] | null;
  problem?: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canRemove: boolean;
  onChange: (patch: Partial<ChainRow>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  // A model check can end while a picker is open. Its list stays as it was
  // opened: choices that move or vanish under the mouse can't be clicked.
  const [opened, setOpened] = useState<RuntimeInfo[] | null>(null);
  const catalog = opened ?? latest;
  const hold = (open: boolean) => setOpened(open ? latest : null);
  const runtime = catalog?.find((r) => r.id === row.runtime);
  const model = runtime?.models.find((m) => m.id === row.model);
  const position = chainPosition(index);
  const models = runtime?.models ?? [];
  // Only the providers the workers reported models for: the ones they have
  // credentials for. The model list shows the chosen provider's models.
  const providers = modelProviders(models);
  const provider = model ? providerOf(model) : providers[0]?.id;
  const providerModels = models.filter((m) => providerOf(m) === provider);

  function chooseModel(next: RuntimeModel | undefined) {
    if (!next) return;
    // Keep the level when the new model offers it too.
    const keeps = row.thinking && next.thinking?.levels.includes(row.thinking);
    onChange({ model: next.id, thinking: keeps ? row.thinking : undefined });
  }

  // The model's levels, plus a saved one it no longer offers so the picker
  // still shows it (the row reports the problem).
  const kind = model?.thinking?.kind;
  const levels = model?.thinking?.levels ?? [];
  const stale = row.thinking && !levels.includes(row.thinking) ? [row.thinking] : [];
  const levelItems = [
    { value: DEFAULT_LEVEL, label: defaultLevelLabel(model?.thinking) },
    ...[...levels, ...stale].map((level) => ({ value: level, label: capitalize(levelLabel(level, kind)) })),
  ];
  return (
    <li
      className={cn(
        "@container space-y-2 rounded-lg border bg-card p-3",
        problem && "border-destructive/40"
      )}
    >
      {/* One row when there is room: position, runtime, provider, model,
          level and the row's buttons. Two columns otherwise. */}
      <div className="grid grid-cols-2 items-center gap-2 @3xl:grid-cols-[5rem_minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,1.4fr)_minmax(0,1.6fr)_auto]">
        <span className="whitespace-nowrap font-medium text-[11px] text-muted-foreground uppercase tracking-wide @max-3xl:order-first">
          {position}
        </span>
        <RowSelect
          onOpenChange={hold}
          items={(catalog ?? []).map((r) => ({ value: r.id, label: r.name }))}
          label={`${position} runtime`}
          onChange={(value) => {
            const next = catalog?.find((r) => r.id === value);
            onChange({ runtime: value, model: next?.models[0]?.id ?? "", thinking: undefined });
          }}
          placeholder="Runtime"
          value={row.runtime}
        />
        <RowSelect
          onOpenChange={hold}
          items={providers.map((p) => ({ value: p.id, label: p.name }))}
          label={`${position} provider`}
          onChange={(value) => chooseModel(models.find((m) => providerOf(m) === value))}
          placeholder="Provider"
          value={provider}
        />
        <RowSelect
          onOpenChange={hold}
          items={providerModels.map((m) => ({ value: m.id, label: m.name }))}
          label={`${position} model`}
          onChange={(value) => chooseModel(providerModels.find((m) => m.id === value))}
          placeholder="Model"
          value={row.model}
        />
        {levelItems.length > 1 ? (
          <RowSelect
            onOpenChange={hold}
            items={levelItems}
            label={`${position} ${levelNoun(model?.thinking)}`}
            onChange={(value) => onChange({ thinking: value === DEFAULT_LEVEL ? undefined : value })}
            placeholder={capitalize(levelNoun(model?.thinking))}
            title={
              model?.thinking?.kind === "effort"
                ? "How much effort the model puts into thinking and replying"
                : "How much the model thinks before replying"
            }
            value={row.thinking ?? DEFAULT_LEVEL}
          />
        ) : (
          // Keeps the buttons in their column for a model without levels.
          <span aria-hidden />
        )}
        <div className="flex justify-end gap-0.5 @max-3xl:order-first">
          <Button
            aria-label={`Move ${position.toLowerCase()} up`}
            disabled={!canMoveUp}
            onClick={() => onMove(-1)}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <ArrowUpIcon />
          </Button>
          <Button
            aria-label={`Move ${position.toLowerCase()} down`}
            disabled={!canMoveDown}
            onClick={() => onMove(1)}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <ArrowDownIcon />
          </Button>
          <Button
            aria-label={`Remove ${position.toLowerCase()}`}
            disabled={!canRemove}
            onClick={onRemove}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </div>
      </div>
      {runtime && <p className="text-muted-foreground text-xs @3xl:pl-22">{runtime.description}</p>}
      {problem && (
        <p className="flex items-center gap-1.5 text-destructive text-xs @3xl:pl-22">
          <TriangleAlertIcon className="size-3.5" />
          {problem}
        </p>
      )}
    </li>
  );
}

/**
 * One picker of a chain row. It fills its grid cell, so a long label is cut
 * short with an ellipsis; the trigger's tooltip has it whole. A saved value
 * the list lacks shows as is (the row reports the problem).
 */
function RowSelect({
  label,
  placeholder,
  items,
  value,
  onChange,
  onOpenChange,
  title,
}: {
  /** The trigger's accessible name, e.g. "Primary model". */
  label: string;
  placeholder: string;
  items: { value: string; label: string }[];
  value: string | undefined;
  onChange: (value: string) => void;
  onOpenChange: (open: boolean) => void;
  /** Tooltip; the selected label by default. */
  title?: string;
}) {
  const text = (current: unknown) =>
    typeof current === "string" && current
      ? (items.find((item) => item.value === current)?.label ?? current)
      : null;
  return (
    <Select
      disabled={!items.length}
      items={items}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next);
      }}
      onOpenChange={onOpenChange}
      // "" shows the placeholder.
      value={value ?? ""}
    >
      <SelectTrigger aria-label={label} className="w-full min-w-0" title={title ?? text(value) ?? undefined}>
        <SelectValue className="min-w-0">
          {(current: unknown) => <span className="truncate">{text(current) ?? placeholder}</span>}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function FormSection({
  title,
  description,
  optional,
  children,
}: {
  title: string;
  description?: ReactNode;
  optional?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="space-y-4">
      <div>
        <h2 className="font-medium text-sm">
          {title}
          {optional && <span className="ml-1 font-normal text-muted-foreground">(optional)</span>}
        </h2>
        {description && <p className="mt-0.5 text-muted-foreground text-xs">{description}</p>}
      </div>
      {children}
    </section>
  );
}

function Field({
  label,
  htmlFor,
  hint,
  error,
  optional,
  srOnlyLabel,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: string;
  error?: string | null;
  optional?: boolean;
  srOnlyLabel?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label className={cn("block font-medium text-sm", srOnlyLabel && "sr-only")} htmlFor={htmlFor}>
        {label}
        {optional && <span className="ml-1 font-normal text-muted-foreground">(optional)</span>}
      </label>
      {children}
      {error ? (
        <p className="text-destructive text-xs">{error}</p>
      ) : (
        hint && <p className="text-muted-foreground text-xs">{hint}</p>
      )}
    </div>
  );
}
