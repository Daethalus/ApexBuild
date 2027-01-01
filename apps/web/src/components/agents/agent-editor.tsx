import { PlusIcon, Trash2Icon, TriangleAlertIcon, XIcon } from "lucide-react";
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
import { cn } from "@/lib/utils";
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
  addModelRow,
  changeRow,
  choicesFromRows,
  type ModelRow,
  PrioritySelect,
  rowsFromChoices,
  turnsNote,
} from "./model-priority";
import {
  capitalize,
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
  runtimes: ModelRow[];
  isDefault: boolean;
};

/** A new agent's form: the catalog's first runtime and model. Same keys on every call. */
const emptyDraft = (catalog: RuntimeInfo[]): Draft => {
  const runtime = catalog[0];
  return {
    name: "",
    description: "",
    role: "manager",
    instructions: "",
    runtimes: runtime
      ? [{ key: "row-0", runtime: runtime.id, model: runtime.models[0]?.id ?? "", priority: 1 }]
      : [],
    isDefault: false,
  };
};

const draftOf = (agent: AgentDefinition): Draft => ({
  name: agent.name,
  description: agent.description,
  role: agent.role,
  instructions: agent.instructions,
  runtimes: rowsFromChoices(agent.runtimes),
  isDefault: agent.isDefault,
});

type LoadState = "loading" | "ready" | "not-found" | "error";

/** Create (`agentId` null) or edit an agent. */
export function AgentEditor({ agentId }: { agentId: string | null }) {
  const workspace = useWorkspaceSlug();
  const router = useRouter();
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
  const updateRow = (key: string, patch: Partial<ModelRow>) =>
    edit((d) => ({ ...d, runtimes: changeRow(d.runtimes, key, patch) }));
  const removeRow = (key: string) =>
    edit((d) => ({ ...d, runtimes: d.runtimes.filter((r) => r.key !== key) }));
  const addRow = () =>
    edit((d) => {
      if (!catalog?.length) return d;
      // Suggest the first runtime and model the agent doesn't have yet.
      const used = new Set(d.runtimes.map((r) => `${r.runtime}/${r.model}`));
      const next =
        catalog
          .flatMap((r) => r.models.map((m) => ({ runtime: r.id, model: m.id })))
          .find((c) => !used.has(`${c.runtime}/${c.model}`)) ?? {
          runtime: catalog[0].id,
          model: catalog[0].models[0]?.id ?? "",
        };
      return { ...d, runtimes: addModelRow(d.runtimes, next) };
    });

  const rowProblems = draft ? chainProblems(draft.runtimes, catalog) : new Map<string, string>();
  const nameError = draft && !draft.name.trim() ? "Give the agent a name." : null;
  const chainError = draft && !draft.runtimes.length ? "Add at least one model." : null;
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
      runtimes: choicesFromRows(draft.runtimes),
      isDefault: draft.role === "manager" && draft.isDefault,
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

      {/* `relative` keeps absolute `sr-only` content in here, not in the document. */}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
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
              description="Each model runs on a runtime, the agent implementation the worker hosts. Priority 1 is tried first; when it can't start or fails before writing any of the reply, the next priority takes over. Models with the same priority take turns: each new session starts with the next one and stays with it."
              title="Models"
            >
              <ModelCheckNote discovery={discovery} />
              <ol className="space-y-2">
                {draft.runtimes.map((row, i) => (
                  <RuntimeRow
                    canRemove={draft.runtimes.length > 1}
                    catalog={catalog}
                    index={i}
                    key={row.key}
                    onChange={(patch) => updateRow(row.key, patch)}
                    onRemove={() => removeRow(row.key)}
                    problem={rowProblems.get(row.key)}
                    row={row}
                    turns={turnsNote(row, draft.runtimes, catalog)}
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
                Add model
              </Button>
            </FormSection>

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
function chainProblems(rows: ModelRow[], catalog: RuntimeInfo[] | null) {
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
    } else if (seen.has(id)) problems.set(row.key, "The same runtime and model are already in the list.");
    seen.add(id);
  }
  return problems;
}

function RuntimeRow({
  row,
  index,
  catalog: latest,
  problem,
  turns,
  canRemove,
  onChange,
  onRemove,
}: {
  row: ModelRow;
  index: number;
  catalog: RuntimeInfo[] | null;
  problem?: string;
  /** Which models it takes turns with. */
  turns: string | null;
  canRemove: boolean;
  onChange: (patch: Partial<ModelRow>) => void;
  onRemove: () => void;
}) {
  // A model check can end while a picker is open. Its list stays as it was
  // opened: choices that move or vanish under the mouse can't be clicked.
  const [opened, setOpened] = useState<RuntimeInfo[] | null>(null);
  const catalog = opened ?? latest;
  const hold = (open: boolean) => setOpened(open ? latest : null);
  const runtime = catalog?.find((r) => r.id === row.runtime);
  const model = runtime?.models.find((m) => m.id === row.model);
  const name = `Model ${index + 1}`;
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
      {/* One row when there is room: priority, runtime, provider, model,
          level and the remove button. Two columns otherwise. */}
      <div className="grid grid-cols-2 items-center gap-2 @3xl:grid-cols-[7.5rem_minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,1.4fr)_minmax(0,1.6fr)_auto]">
        <PrioritySelect
          className="w-full @max-3xl:order-first"
          label={`${name} priority`}
          onChange={(priority) => onChange({ priority })}
          value={row.priority}
        />
        <RowSelect
          onOpenChange={hold}
          items={(catalog ?? []).map((r) => ({ value: r.id, label: r.name }))}
          label={`${name} runtime`}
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
          label={`${name} provider`}
          onChange={(value) => chooseModel(models.find((m) => providerOf(m) === value))}
          placeholder="Provider"
          value={provider}
        />
        <RowSelect
          onOpenChange={hold}
          items={providerModels.map((m) => ({ value: m.id, label: m.name }))}
          label={name}
          onChange={(value) => chooseModel(providerModels.find((m) => m.id === value))}
          placeholder="Model"
          value={row.model}
        />
        {levelItems.length > 1 ? (
          <RowSelect
            onOpenChange={hold}
            items={levelItems}
            label={`${name} ${levelNoun(model?.thinking)}`}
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
          // Keeps the button in its column for a model without levels.
          <span aria-hidden />
        )}
        <div className="flex justify-end @max-3xl:order-first">
          <Button
            aria-label={`Remove ${name.toLowerCase()}`}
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
      {(runtime || turns) && (
        <p className="text-muted-foreground text-xs @3xl:pl-32">
          {turns && <span className="text-foreground">{turns} </span>}
          {runtime?.description}
        </p>
      )}
      {problem && (
        <p className="flex items-center gap-1.5 text-destructive text-xs @3xl:pl-32">
          <TriangleAlertIcon className="size-3.5" />
          {problem}
        </p>
      )}
    </li>
  );
}

/**
 * One picker of a model's row. It fills its grid cell, so a long label is cut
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
  /** The trigger's accessible name, e.g. "Model 1 runtime". */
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
