import { KeyRoundIcon, PencilIcon, PlusIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { type FormEvent, Fragment, useCallback, useEffect, useState } from "react";

import { SettingsGroup, SettingsPageHeader } from "@/components/settings/settings-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { request } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { endpointName, type ModelEndpointApi, parseBaseUrl } from "@apex/protocol/model-endpoints";
import {
  type AddModelSecretInput,
  isEndpointSecret,
  MODEL_PROVIDERS,
  MODEL_SECRET_LABEL_LIMIT,
  MODEL_SECRET_RUNTIMES,
  MODEL_SECRET_VALUE_LIMIT,
  type ModelSecret,
  type ModelSecretList,
  type ModelSecretSettingsInput,
  type ModelSecretStrategy,
  type UpdateModelSecretInput,
} from "@apex/protocol/model-secrets";

import { MODEL_SECRETS_CHANGE } from "../usage/model-usage";

type Provider = (typeof MODEL_PROVIDERS)[number];
type Definition = Provider["secrets"][number];

const API = "/api/account/model-secrets";

const runtimeNames = (provider: Provider) => provider.runtimes.map((id) => MODEL_SECRET_RUNTIMES[id]);

const definitionOf = (provider: Provider, secret: ModelSecret): Definition =>
  provider.secrets.find((definition) => definition.name === secret.name) ?? provider.secrets[0];

/** The user's secrets for `provider`, in the order they were added. */
const secretsOf = (provider: Provider, secrets: ModelSecret[]) =>
  secrets.filter((secret) => provider.secrets.some((definition) => definition.name === secret.name));

/** "API key ••••1234", or what a pasted file is. */
const hintOf = (definition: Definition, secret: ModelSecret) => {
  if (secret.hint === "file") return `${definition.label} · a file's contents`;
  return secret.hint ? `${definition.label} ••••${secret.hint}` : "No key";
};

/** What serves a secret's models: the provider, or the address the user gave. */
const placeOf = (provider: Provider, { name, endpoint }: ModelSecret) =>
  endpoint && isEndpointSecret(name) ? endpointName(endpoint.baseUrl) : provider.name;

const ENDPOINT_APIS: { id: ModelEndpointApi; label: string; summary: string }[] = [
  { id: "responses", label: "Responses", summary: "For Codex and Pi. The service must have /responses." },
  { id: "chat-completions", label: "Chat Completions", summary: "For Pi only. Nearly every service has it." },
];

const apiLabel = (api: ModelEndpointApi) => ENDPOINT_APIS.find(({ id }) => id === api)?.label ?? api;

/** Whether an endpoint's models are still to be read, by the model check that saving it started. */
const unread = ({ endpoint }: ModelSecret) => Boolean(endpoint && endpoint.models === null && !endpoint.error);

/** How often the list is loaded again while a model check reads an endpoint, and how many times at most. */
const READ_POLL_MS = 3_000;
const READ_POLLS = 40;

const STRATEGIES: { id: ModelSecretStrategy; label: string; summary: string }[] = [
  {
    id: "round-robin",
    label: "Round robin",
    summary: "Shares your runs between them, so that all plans stay about equally used.",
  },
  {
    id: "in-order",
    label: "One after the other",
    summary: "Uses the first in the list until its plan has no usage left, then the next.",
  },
];

/** What a dialog is open for. */
type Editing = { provider: Provider; secret: ModelSecret | null };

/**
 * Settings → Model secrets: the signed-in user's own (docs/user-ownership.md).
 * Every run of theirs gets them, in every workspace: their chats, the tasks
 * they start a manager on, their subagents, the workflows they execute and
 * their director. A provider can have several; agents don't see them, and which
 * one a run uses follows the strategy chosen here. The page lists only the
 * providers the user configured, so it stays short however many providers the
 * runtimes support; the rest are a search away in "Add secret".
 */
export function ModelSecretsSettings({
  embedded = false,
  onConfiguredChange,
}: {
  /** Skip the section's own heading, when another settings page embeds it. */
  embedded?: boolean;
  /** Whether the user has at least one model secret, once loaded or changed. */
  onConfiguredChange?: (configured: boolean) => void;
} = {}) {
  const [secrets, setSecrets] = useState<ModelSecret[]>([]);
  const [strategy, setStrategy] = useState<ModelSecretStrategy>("round-robin");
  const [developmentKey, setDevelopmentKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<{ provider: Provider; secret: ModelSecret } | null>(null);
  const [busy, setBusy] = useState(false);

  const configured = MODEL_PROVIDERS.filter((provider) => secretsOf(provider, secrets).length > 0);

  const apply = useCallback(
    (list: ModelSecretList) => {
      setSecrets(list.secrets);
      setStrategy(list.strategy);
      setDevelopmentKey(list.developmentKey);
      setError(null);
      onConfiguredChange?.(list.secrets.length > 0);
    },
    [onConfiguredChange]
  );

  const load = useCallback(async () => {
    try {
      apply(await request<ModelSecretList>(API));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the model secrets.");
    } finally {
      setLoading(false);
    }
  }, [apply]);

  useEffect(() => {
    let cancelled = false;
    request<ModelSecretList>(API).then(
      (list) => {
        if (cancelled) return;
        apply(list);
        setLoading(false);
      },
      (err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load the model secrets.");
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [apply]);

  // A model check reads a new endpoint's models in a few seconds, if a worker is online.
  const [polls, setPolls] = useState(0);
  const waiting = secrets.some(unread) && polls < READ_POLLS;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      request<ModelSecretList>(API).then(apply, () => {}).finally(() => setPolls((count) => count + 1));
    }, READ_POLL_MS);
    return () => clearTimeout(timer);
  }, [waiting, polls, apply]);

  const changeStrategy = async (next: ModelSecretStrategy) => {
    const previous = strategy;
    setStrategy(next);
    setError(null);
    try {
      const body: ModelSecretSettingsInput = { strategy: next };
      await request(API, { method: "PATCH", body: JSON.stringify(body) });
    } catch (err) {
      setStrategy(previous);
      setError(err instanceof Error ? err.message : "Could not save the setting.");
    }
  };

  const remove = async () => {
    if (!removing) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await request<void>(`${API}/${removing.secret.id}`, { method: "DELETE" });
      setNotice(`Removed "${removing.secret.label}" from ${removing.provider.name}.`);
      window.dispatchEvent(new Event(MODEL_SECRETS_CHANGE));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove it.");
    } finally {
      setRemoving(null);
      setBusy(false);
      await load();
    }
  };

  return (
    <>
      {!embedded && <SettingsPageHeader slug="model-secrets" />}
      {developmentKey && (
        <div className="mb-8 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <p>
            Secrets are encrypted with the development key. Set <code className="font-mono">APEX_SECRETS_KEY</code>{" "}
            before storing real keys.
          </p>
        </div>
      )}
      {error && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
          <Button onClick={() => void load()} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      )}
      {notice && (
        <p aria-live="polite" className="mb-6 rounded-lg border bg-muted/40 p-3 text-sm">
          {notice}
        </p>
      )}
      {loading ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading model secrets…
        </p>
      ) : (
        <div className="space-y-4">
          <SettingsGroup title="Secrets">
            <div className="flex items-start gap-3 py-4">
              <div className="min-w-0 flex-1">
                <p className="font-medium text-sm">Keys for model providers</p>
                <p className="mt-1 text-muted-foreground text-sm">
                  Your runs get them in every workspace — your chats, the tasks you start, the
                  subagents your managers spawn, the workflows you execute and your director — in
                  place of the worker&apos;s own credentials for the same provider. Providers you
                  don&apos;t set here use the worker&apos;s. Add several for one provider, such as
                  two subscriptions, to use them all.
                </p>
              </div>
              <Button onClick={() => setPicking(true)} size="sm">
                <PlusIcon />Add secret
              </Button>
            </div>
            {configured.length === 0 ? (
              <p className="py-5 text-muted-foreground text-sm">
                No model secrets yet. Your agents use the worker&apos;s own credentials.
              </p>
            ) : (
              configured.map((provider) => (
                <ProviderSecrets
                  key={provider.id}
                  onEdit={(secret) => setEditing({ provider, secret })}
                  onRemove={(secret) => setRemoving({ provider, secret })}
                  provider={provider}
                  secrets={secretsOf(provider, secrets)}
                  waiting={waiting}
                />
              ))
            )}
          </SettingsGroup>
          {!embedded && <StrategyChoice onChange={(next) => void changeStrategy(next)} value={strategy} />}
          <p className="text-muted-foreground text-xs">
            Runs that start after a change use it. Agents in a sandbox can read the secrets their
            run gets. Values are encrypted at rest and never shown again; nobody else sees them,
            workspace admins included.
          </p>
        </div>
      )}

      <Dialog onOpenChange={setPicking} open={picking}>
        {picking && (
          <ProviderPicker
            onPick={(provider) => {
              setPicking(false);
              setEditing({ provider, secret: null });
            }}
            secrets={secrets}
          />
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setEditing(null)} open={editing !== null}>
        {editing && (
          <SecretForm
            key={editing.secret?.id ?? editing.provider.id}
            onSaved={async (message) => {
              setEditing(null);
              setNotice(message);
              setPolls(0);
              window.dispatchEvent(new Event(MODEL_SECRETS_CHANGE));
              await load();
            }}
            provider={editing.provider}
            secret={editing.secret}
          />
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setRemoving(null)} open={removing !== null}>
        {removing && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove &quot;{removing.secret.label}&quot;?</DialogTitle>
              <DialogDescription>
                {removing.secret.endpoint
                  ? `Agents that use a model at ${placeOf(removing.provider, removing.secret)} need another one, unless you have another key for it.`
                  : secretsOf(removing.provider, secrets).length > 1
                  ? `Runs that start from now on use your other ${removing.provider.name} secrets.`
                  : `Runs that start from now on use the worker's own credentials for ${removing.provider.name}, if it has any.`}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button disabled={busy} onClick={() => void remove()} variant="destructive">
                {busy && <Spinner />}Remove
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

/** One configured provider, which runtimes use it, and each of its secrets. */
function ProviderSecrets({
  provider,
  secrets,
  waiting,
  onEdit,
  onRemove,
}: {
  provider: Provider;
  secrets: ModelSecret[];
  /** Endpoints without models are expected to get them any moment. */
  waiting: boolean;
  onEdit: (secret: ModelSecret) => void;
  onRemove: (secret: ModelSecret) => void;
}) {
  return (
    <div className="space-y-3 py-4">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <p className="truncate font-medium text-sm">{provider.name}</p>
        <RuntimeBadges provider={provider} />
      </div>
      <ul aria-label={`${provider.name} secrets`} className="space-y-3">
        {secrets.map((secret) => (
          <li className="flex min-w-0 items-center gap-3" key={secret.id}>
            <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{secret.label}</p>
              <p className="truncate text-muted-foreground text-xs">
                {secret.endpoint &&
                  isEndpointSecret(secret.name) &&
                  `${endpointName(secret.endpoint.baseUrl)} · ${apiLabel(secret.endpoint.api)} · `}
                {hintOf(definitionOf(provider, secret), secret)} · updated{" "}
                {new Date(secret.updatedAt).toLocaleDateString()}
              </p>
              {secret.endpoint && <EndpointModels endpoint={secret.endpoint} waiting={waiting} />}
              {!secret.readable && (
                <p className="text-destructive text-xs">Can&apos;t be read with the current key. Replace it.</p>
              )}
            </div>
            <Button
              aria-label={`Edit ${provider.name} ${secret.label}`}
              onClick={() => onEdit(secret)}
              size="icon-sm"
              variant="ghost"
            >
              <PencilIcon />
            </Button>
            <Button
              aria-label={`Remove ${provider.name} ${secret.label}`}
              onClick={() => onRemove(secret)}
              size="icon-sm"
              variant="ghost"
            >
              <Trash2Icon />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What reading an endpoint's models led to. */
function EndpointModels({
  endpoint: { models, error },
  waiting,
}: {
  endpoint: NonNullable<ModelSecret["endpoint"]>;
  waiting: boolean;
}) {
  if (error) {
    return (
      <p className="text-destructive text-xs">
        {error}
        {models ? ` Agents are still offered the ${models} it had before.` : ""}
      </p>
    );
  }
  if (models !== null) {
    return <p className="text-muted-foreground text-xs">{models === 1 ? "1 model" : `${models} models`} to choose in Agents</p>;
  }
  return waiting ? (
    <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
      <Spinner className="size-3" />
      Reading its models…
    </p>
  ) : (
    <p className="text-muted-foreground text-xs">Its models are read when a worker is online.</p>
  );
}

/** Which of a provider's secrets a run uses. */
function StrategyChoice({
  value,
  onChange,
}: {
  value: ModelSecretStrategy;
  onChange: (strategy: ModelSecretStrategy) => void;
}) {
  return (
    <fieldset className="pb-4">
      <legend className="font-medium text-sm">When a provider has several secrets</legend>
      <p className="mt-1 mb-3 text-muted-foreground text-sm">
        Keys that bill per token are only used when no plan has usage left.
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {STRATEGIES.map(({ id, label, summary }) => (
          <RadioCard checked={value === id} key={id} label={label} name="model-secret-strategy" onSelect={() => onChange(id)}>
            {summary}
          </RadioCard>
        ))}
      </div>
    </fieldset>
  );
}

function RadioCard({
  name,
  label,
  checked,
  disabled = false,
  onSelect,
  children,
}: {
  name: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onSelect: () => void;
  children?: string;
}) {
  return (
    <label
      className={cn(
        "block cursor-pointer rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50",
        checked ? "border-primary bg-primary/5" : "hover:bg-muted/50"
      )}
    >
      <input checked={checked} className="sr-only" disabled={disabled} name={name} onChange={onSelect} type="radio" />
      <span className="block font-medium text-sm">{label}</span>
      {children && <span className="block text-muted-foreground text-xs">{children}</span>}
    </label>
  );
}

function RuntimeBadges({ provider }: { provider: Provider }) {
  return runtimeNames(provider).map((name) => (
    <Badge key={name} variant="outline">
      {name}
    </Badge>
  ));
}

/** Search the catalog. A provider that has secrets can get another one. */
function ProviderPicker({
  secrets,
  onPick,
}: {
  secrets: ModelSecret[];
  onPick: (provider: Provider) => void;
}) {
  return (
    <DialogContent className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Add a model secret</DialogTitle>
        <DialogDescription>Choose its provider. You can add several for the same one.</DialogDescription>
      </DialogHeader>
      <Command className="rounded-lg! border bg-transparent p-0" label="Model providers">
        <CommandInput autoFocus placeholder="Search providers" />
        <CommandList className="max-h-80">
          <CommandEmpty>No provider matches.</CommandEmpty>
          {MODEL_PROVIDERS.map((provider) => {
            const added = secretsOf(provider, secrets).length;
            return (
              <CommandItem
                key={provider.id}
                keywords={[provider.name, provider.description, ...runtimeNames(provider)]}
                onSelect={() => onPick(provider)}
                value={provider.id}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="truncate">{provider.name}</p>
                    <RuntimeBadges provider={provider} />
                  </div>
                  <p className="truncate text-muted-foreground text-xs">{provider.description}</p>
                </div>
                {added > 0 && <span className="shrink-0 text-muted-foreground text-xs">{added} added</span>}
              </CommandItem>
            );
          })}
        </CommandList>
      </Command>
    </DialogContent>
  );
}

/** A new secret, or one to rename or replace: its stored value stays when the field is blank. */
function SecretForm({
  provider,
  secret,
  onSaved,
}: {
  provider: Provider;
  /** Null: a new one. */
  secret: ModelSecret | null;
  onSaved: (message: string) => Promise<void>;
}) {
  const [name, setName] = useState<Definition["name"]>(secret?.name ?? provider.secrets[0].name);
  const [value, setValue] = useState("");
  const [label, setLabel] = useState(secret?.label ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const definition = provider.secrets.find((candidate) => candidate.name === name) ?? provider.secrets[0];
  const multiline = "multiline" in definition && definition.multiline === true;
  const isEndpoint = "endpoint" in definition && definition.endpoint === true;
  const [baseUrl, setBaseUrl] = useState(secret?.endpoint?.baseUrl ?? "");
  const [speaks, setSpeaks] = useState<ModelEndpointApi>(secret?.endpoint?.api ?? "responses");
  const parsed = parseBaseUrl(baseUrl);
  // The server wants the key again for another address.
  const moved = Boolean(secret?.endpoint) && "baseUrl" in parsed && parsed.baseUrl !== secret?.endpoint?.baseUrl;
  const needsKey = moved && secret?.hint !== "";
  const changedEndpoint = isEndpoint && (moved || speaks !== secret?.endpoint?.api);
  const renamed = label.trim() !== "" && label.trim() !== secret?.label;
  const ready = isEndpoint
    ? Boolean(baseUrl.trim()) &&
      (!secret || (needsKey ? Boolean(value.trim()) : Boolean(value.trim()) || renamed || changedEndpoint || "problem" in parsed))
    : Boolean(value.trim()) || (Boolean(secret) && renamed);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !ready) return;
    if (isEndpoint && "problem" in parsed) {
      setError(parsed.problem);
      return;
    }
    const endpoint = isEndpoint && "baseUrl" in parsed ? { baseUrl: parsed.baseUrl, api: speaks } : undefined;
    setSaving(true);
    setError(null);
    try {
      if (secret) {
        const body: UpdateModelSecretInput = {
          ...(value.trim() && { value }),
          ...(renamed && { label }),
          ...(changedEndpoint && { endpoint }),
        };
        await request(`${API}/${secret.id}`, { method: "PATCH", body: JSON.stringify(body) });
        await onSaved(`Saved "${label.trim() || secret.label}".`);
      } else {
        const body: AddModelSecretInput = { name, value, ...(label.trim() && { label }), ...(endpoint && { endpoint }) };
        const added = await request<{ secret: ModelSecret }>(API, { method: "POST", body: JSON.stringify(body) });
        await onSaved(
          added.secret.endpoint
            ? `Added "${added.secret.label}"${endpoint ? "" : ` to ${provider.name}`}. Once its models are read, choose one for an agent in Agents.`
            : `Added "${added.secret.label}" to ${provider.name}. Runs that start from now on can use it.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save it.");
      setSaving(false);
    }
  };

  const field = {
    "aria-describedby": "model-secret-value-description",
    autoComplete: "off",
    disabled: saving,
    id: "model-secret-value",
    maxLength: MODEL_SECRET_VALUE_LIMIT,
    placeholder: needsKey
      ? "Enter the key for the new base URL"
      : secret?.hint
        ? secret.hint === "file"
          ? "Leave blank to keep the stored value"
          : `••••${secret.hint} (leave blank to keep)`
        : definition.placeholder,
    spellCheck: false,
    value,
  };
  const change = (next: string) => {
    setValue(next);
    setError(null);
  };

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{secret ? `${provider.name}: ${secret.label}` : `Add a secret for ${provider.name}`}</DialogTitle>
        <DialogDescription>{provider.description}</DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={submit}>
        {!secret && provider.secrets.length > 1 && (
          <fieldset>
            <legend className="mb-1.5 font-medium text-sm">Type</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {provider.secrets.map((candidate) => (
                <RadioCard
                  checked={candidate.name === name}
                  disabled={saving}
                  key={candidate.name}
                  label={candidate.label}
                  name="model-secret-type"
                  onSelect={() => {
                    setName(candidate.name);
                    change("");
                  }}
                />
              ))}
            </div>
          </fieldset>
        )}
        {isEndpoint && (
          <>
            <div className="space-y-1.5 text-sm">
              <label className="block font-medium" htmlFor="model-secret-base-url">
                Base URL
              </label>
              <Input
                aria-describedby="model-secret-base-url-description"
                autoComplete="off"
                className="font-mono"
                disabled={saving}
                id="model-secret-base-url"
                inputMode="url"
                onChange={(event) => {
                  setBaseUrl(event.target.value);
                  setError(null);
                }}
                placeholder="https://openrouter.ai/api/v1"
                spellCheck={false}
                value={baseUrl}
              />
              <p className="text-muted-foreground text-xs" id="model-secret-base-url-description">
                Usually ends in <code className="font-mono">/v1</code>. It has to be reachable from where your agents
                run: in a container, <code className="font-mono">localhost</code> is the container itself.
              </p>
            </div>
            <fieldset>
              <legend className="mb-1.5 font-medium text-sm">API</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {ENDPOINT_APIS.map(({ id, label, summary }) => (
                  <RadioCard
                    checked={speaks === id}
                    disabled={saving}
                    key={id}
                    label={label}
                    name="model-secret-api"
                    onSelect={() => setSpeaks(id)}
                  >
                    {summary}
                  </RadioCard>
                ))}
              </div>
            </fieldset>
          </>
        )}
        <div className="space-y-1.5 text-sm">
          <div className="flex items-baseline gap-2">
            <label className="font-medium" htmlFor={field.id}>
              {definition.label}
              {isEndpoint && !secret && <span className="font-normal text-muted-foreground"> (optional)</span>}
            </label>
            <code className="min-w-0 flex-1 truncate font-mono text-muted-foreground text-xs">{definition.name}</code>
          </div>
          {multiline ? (
            <Textarea {...field} className="min-h-32 font-mono text-xs" onChange={(event) => change(event.target.value)} />
          ) : (
            <Input {...field} className="font-mono" onChange={(event) => change(event.target.value)} type="password" />
          )}
          <p className="text-muted-foreground text-xs" id={field["aria-describedby"]}>
            <Described text={definition.description} />
            {secret && !secret.readable && (
              <span className="text-destructive"> Can&apos;t be read with the current key; replace it.</span>
            )}
          </p>
        </div>
        <div className="space-y-1.5 text-sm">
          <label className="block font-medium" htmlFor="model-secret-label">
            Name{!secret && <span className="font-normal text-muted-foreground"> (optional)</span>}
          </label>
          <Input
            autoComplete="off"
            disabled={saving}
            id="model-secret-label"
            maxLength={MODEL_SECRET_LABEL_LIMIT}
            onChange={(event) => {
              setLabel(event.target.value);
              setError(null);
            }}
            placeholder="Work, Personal, …"
            value={label}
          />
        </div>
        {error && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button disabled={saving || !ready} type="submit">
            {saving && <Spinner />}
            {saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

/** Help text with `code` spans. */
function Described({ text }: { text: string }) {
  return text.split("`").map((part, i) =>
    i % 2 === 1 ? (
      <code className="whitespace-nowrap font-mono" key={i}>
        {part}
      </code>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    )
  );
}
