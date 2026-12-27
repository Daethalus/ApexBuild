import { KeyRoundIcon, PencilIcon, PlusIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { type FormEvent, Fragment, useCallback, useEffect, useMemo, useState } from "react";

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
import {
  MODEL_PROVIDERS,
  MODEL_SECRET_RUNTIMES,
  MODEL_SECRET_VALUE_LIMIT,
  type ModelSecret,
  type ModelSecretList,
} from "@apex/protocol/model-secrets";

import { MODEL_SECRETS_CHANGE } from "../usage/model-usage";

type Provider = (typeof MODEL_PROVIDERS)[number];
type SecretsByName = ReadonlyMap<string, ModelSecret>;

const runtimeNames = (provider: Provider) => provider.runtimes.map((id) => MODEL_SECRET_RUNTIMES[id]);

/** The provider's secrets that are set, in catalog order. */
const storedSecrets = (provider: Provider, stored: SecretsByName) =>
  provider.secrets.flatMap((definition) => {
    const secret = stored.get(definition.name);
    return secret ? [{ definition, secret }] : [];
  });

/**
 * Settings → Model secrets: the signed-in user's own (docs/user-ownership.md).
 * Every run of theirs gets them, in every workspace: their chats, the tasks
 * they start a manager on, their subagents, the workflows they execute and
 * their director. The page lists only the providers the user configured, so
 * it stays short however many providers the runtimes support; the rest are a
 * search away in "Add provider".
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
  const apiBase: string | null = "/api/account/model-secrets";
  const [secrets, setSecrets] = useState<ModelSecret[]>([]);
  const [developmentKey, setDevelopmentKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState<Provider | null>(null);
  const [removing, setRemoving] = useState<Provider | null>(null);
  const [busy, setBusy] = useState(false);

  const stored: SecretsByName = useMemo(
    () => new Map(secrets.map((secret) => [secret.name, secret])),
    [secrets]
  );
  const configured = MODEL_PROVIDERS.filter((provider) => storedSecrets(provider, stored).length > 0);

  const apply = useCallback(
    (list: ModelSecretList) => {
      setSecrets(list.secrets);
      setDevelopmentKey(list.developmentKey);
      setError(null);
      onConfiguredChange?.(list.secrets.length > 0);
    },
    [onConfiguredChange]
  );

  const load = useCallback(async () => {
    if (!apiBase) return;
    try {
      apply(await request<ModelSecretList>(apiBase));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the model secrets.");
    } finally {
      setLoading(false);
    }
  }, [apiBase, apply]);

  useEffect(() => {
    if (!apiBase) return;
    let cancelled = false;
    request<ModelSecretList>(apiBase).then(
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
  }, [apiBase, apply]);

  const remove = async () => {
    if (!apiBase || !removing) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      for (const { definition } of storedSecrets(removing, stored)) {
        await request<void>(`${apiBase}/${definition.name}`, { method: "DELETE" });
      }
      setNotice(`Removed the ${removing.name} secrets.`);
      window.dispatchEvent(new Event(MODEL_SECRETS_CHANGE));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove them.");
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
          <SettingsGroup title="Providers">
            <div className="flex items-start gap-3 py-4">
              <div className="min-w-0 flex-1">
                <p className="font-medium text-sm">Keys for model providers</p>
                <p className="mt-1 text-muted-foreground text-sm">
                  Your runs get them in every workspace — your chats, the tasks you start, the
                  subagents your managers spawn, the workflows you execute and your director — in
                  place of the worker&apos;s own credentials for the same provider. Providers you
                  don&apos;t set here use the worker&apos;s.
                </p>
              </div>
              <Button onClick={() => setPicking(true)} size="sm">
                <PlusIcon />Add provider
              </Button>
            </div>
            {configured.length === 0 ? (
              <p className="py-5 text-muted-foreground text-sm">
                No model secrets yet. Your agents use the worker&apos;s own credentials.
              </p>
            ) : (
              configured.map((provider) => (
                <ProviderRow
                  key={provider.id}
                  onEdit={() => setEditing(provider)}
                  onRemove={() => setRemoving(provider)}
                  provider={provider}
                  stored={stored}
                />
              ))
            )}
          </SettingsGroup>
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
              setEditing(provider);
            }}
            stored={stored}
          />
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setEditing(null)} open={editing !== null}>
        {editing && apiBase && (
          <ProviderForm
            apiBase={apiBase}
            key={editing.id}
            onSaved={async (message) => {
              setEditing(null);
              setNotice(message);
              window.dispatchEvent(new Event(MODEL_SECRETS_CHANGE));
              await load();
            }}
            provider={editing}
            stored={stored}
          />
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setRemoving(null)} open={removing !== null}>
        {removing && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove the {removing.name} secrets?</DialogTitle>
              <DialogDescription>
                Removes the{" "}
                {storedSecrets(removing, stored)
                  .map(({ definition }) => definition.label)
                  .join(" and ")}
                . Runs that start from now on use the worker&apos;s own credentials for {removing.name}, if it
                has any.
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

/** One configured provider: which runtimes use it and the hints of its secrets. */
function ProviderRow({
  provider,
  stored,
  onEdit,
  onRemove,
}: {
  provider: Provider;
  stored: SecretsByName;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const set = storedSecrets(provider, stored);
  const updated = Math.max(...set.map(({ secret }) => Date.parse(secret.updatedAt)));
  const unreadable = set.filter(({ secret }) => !secret.readable);
  return (
    <div className="flex min-w-0 items-center gap-3 py-4">
      <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <p className="truncate font-medium text-sm">{provider.name}</p>
          <RuntimeBadges provider={provider} />
        </div>
        <p className="truncate text-muted-foreground text-xs">
          {set
            .map(({ definition, secret }) =>
              secret.hint === "file"
                ? `${definition.label} · a file's contents`
                : `${definition.label} ••••${secret.hint}`
            )
            .join(" · ")}{" "}
          · updated{" "}
          {new Date(updated).toLocaleDateString()}
        </p>
        {unreadable.length > 0 && (
          <p className="text-destructive text-xs">
            Can&apos;t read the {unreadable.map(({ definition }) => definition.label).join(" and ")} with the
            current key. Replace {unreadable.length === 1 ? "it" : "them"}.
          </p>
        )}
      </div>
      <Button aria-label={`Edit ${provider.name}`} onClick={onEdit} size="icon-sm" variant="ghost">
        <PencilIcon />
      </Button>
      <Button aria-label={`Remove ${provider.name}`} onClick={onRemove} size="icon-sm" variant="ghost">
        <Trash2Icon />
      </Button>
    </div>
  );
}

function RuntimeBadges({ provider }: { provider: Provider }) {
  return runtimeNames(provider).map((name) => (
    <Badge key={name} variant="outline">
      {name}
    </Badge>
  ));
}

/** Search the catalog. A provider that is already set opens for editing. */
function ProviderPicker({
  stored,
  onPick,
}: {
  stored: SecretsByName;
  onPick: (provider: Provider) => void;
}) {
  return (
    <DialogContent className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Add a model provider</DialogTitle>
        <DialogDescription>Choose the provider whose key your agents should use.</DialogDescription>
      </DialogHeader>
      <Command className="rounded-lg! border bg-transparent p-0" label="Model providers">
        <CommandInput autoFocus placeholder="Search providers" />
        <CommandList className="max-h-80">
          <CommandEmpty>No provider matches.</CommandEmpty>
          {MODEL_PROVIDERS.map((provider) => {
            const added = storedSecrets(provider, stored).length > 0;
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
                {added && <span className="shrink-0 text-muted-foreground text-xs">Added</span>}
              </CommandItem>
            );
          })}
        </CommandList>
      </Command>
    </DialogContent>
  );
}

/**
 * A provider's secrets. Blank fields keep what is stored; a stored one can be
 * marked for removal. Nothing changes until Save.
 */
function ProviderForm({
  apiBase,
  provider,
  stored,
  onSaved,
}: {
  /** `/api/account/model-secrets`. */
  apiBase: string;
  provider: Provider;
  stored: SecretsByName;
  onSaved: (message: string) => Promise<void>;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [removals, setRemovals] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isNew = storedSecrets(provider, stored).length === 0;
  const changes = provider.secrets.filter(
    (definition) => removals.has(definition.name) || values[definition.name]?.trim()
  );

  const toggleRemoval = (name: string) => {
    setRemovals((current) => {
      const next = new Set(current);
      if (!next.delete(name)) next.add(name);
      return next;
    });
    setValues((current) => ({ ...current, [name]: "" }));
    setError(null);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !changes.length) return;
    setSaving(true);
    setError(null);
    try {
      for (const definition of changes) {
        const path = `${apiBase}/${definition.name}`;
        if (removals.has(definition.name)) {
          await request<void>(path, { method: "DELETE" });
        } else {
          await request(path, { method: "PUT", body: JSON.stringify({ value: values[definition.name] }) });
        }
      }
      await onSaved(`Saved ${provider.name}. Runs that start from now on use it.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save it.");
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{isNew ? `Add ${provider.name}` : provider.name}</DialogTitle>
        <DialogDescription>
          {provider.description} Used by {runtimeNames(provider).join(" and ")}.
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={submit}>
        {provider.secrets.map((definition) => {
          const secret = stored.get(definition.name);
          const removed = removals.has(definition.name);
          const multiline = "multiline" in definition && definition.multiline === true;
          const id = `model-secret-${definition.name.toLowerCase()}`;
          return (
            <div className="space-y-1.5 text-sm" key={definition.name}>
              <div className="flex items-baseline gap-2">
                <label className="font-medium" htmlFor={id}>
                  {definition.label}
                </label>
                <code className="min-w-0 flex-1 truncate font-mono text-muted-foreground text-xs">
                  {definition.name}
                </code>
                {secret && (
                  <Button
                    className="h-auto px-1.5 py-0.5 text-xs"
                    disabled={saving}
                    onClick={() => toggleRemoval(definition.name)}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {removed ? "Keep" : "Remove"}
                  </Button>
                )}
              </div>
              {multiline ? (
                <Textarea
                  aria-describedby={`${id}-description`}
                  autoComplete="off"
                  className="min-h-32 font-mono text-xs"
                  disabled={saving || removed}
                  id={id}
                  maxLength={MODEL_SECRET_VALUE_LIMIT}
                  onChange={(event) => {
                    setValues((current) => ({ ...current, [definition.name]: event.target.value }));
                    setError(null);
                  }}
                  placeholder={
                    removed
                      ? "Removed when you save"
                      : secret
                        ? "Leave blank to keep the stored value"
                        : definition.placeholder
                  }
                  spellCheck={false}
                  value={values[definition.name] ?? ""}
                />
              ) : (
                <Input
                  aria-describedby={`${id}-description`}
                  autoComplete="off"
                  className="font-mono"
                  disabled={saving || removed}
                  id={id}
                  maxLength={MODEL_SECRET_VALUE_LIMIT}
                  onChange={(event) => {
                    setValues((current) => ({ ...current, [definition.name]: event.target.value }));
                    setError(null);
                  }}
                  placeholder={
                    removed
                      ? "Removed when you save"
                      : secret
                        ? `••••${secret.hint} (leave blank to keep)`
                        : definition.placeholder
                  }
                  spellCheck={false}
                  type="password"
                  value={values[definition.name] ?? ""}
                />
              )}
              <p className="text-muted-foreground text-xs" id={`${id}-description`}>
                <Described text={definition.description} />
                {secret && !secret.readable && (
                  <span className="text-destructive"> Can&apos;t be read with the current key; replace it.</span>
                )}
              </p>
            </div>
          );
        })}
        {error && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button disabled={saving || !changes.length} type="submit">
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
