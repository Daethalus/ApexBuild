import {
  ChevronDownIcon,
  CircleCheckIcon,
  CopyIcon,
  LogInIcon,
  PencilIcon,
  PlugZapIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { takeSearchParams } from "@/components/github-app/github-redirects";
import { SettingsPageHeader } from "@/components/settings/settings-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { request } from "@/lib/api-client";
import {
  CONNECTOR_AUTH_LABELS,
  CONNECTOR_AUTH_SECRETS,
  CONNECTOR_AUTH_TYPES,
  CONNECTOR_LIMITS,
  connectorSlugFrom,
  type ConnectorAuthType,
  type ConnectorConnectResponse,
  type ConnectorCreateRequest,
  type ConnectorInfo,
  type ConnectorSecretName,
  type ConnectorsInfo,
  type ConnectorTransport,
  type ConnectorUpdateRequest,
} from "@apex/protocol/connectors";

import { useWorkspaces } from "../workspaces/workspaces-provider";

const AUTH_ITEMS = CONNECTOR_AUTH_TYPES.map((type) => ({ value: type, label: CONNECTOR_AUTH_LABELS[type] }));

const TRANSPORT_LABELS: Record<ConnectorTransport, string> = {
  auto: "Automatic (Streamable HTTP, else SSE)",
  http: "Streamable HTTP",
  sse: "HTTP + SSE (older servers)",
};
const TRANSPORT_ITEMS = (Object.keys(TRANSPORT_LABELS) as ConnectorTransport[]).map((value) => ({
  value,
  label: TRANSPORT_LABELS[value],
}));

const STATUS: Record<ConnectorInfo["status"], { label: string; variant: "secondary" | "outline" | "destructive" }> = {
  ready: { label: "Connected", variant: "secondary" },
  disabled: { label: "Off", variant: "outline" },
  needs_sign_in: { label: "Needs sign-in", variant: "outline" },
  expired: { label: "Sign-in expired", variant: "destructive" },
  error: { label: "Can't connect", variant: "destructive" },
};

const message = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/**
 * Settings → Connectors (docs/connectors.md §8): remote MCP servers an admin
 * adds with their credentials (a bearer token, an API key in a header or the
 * query, Basic auth, custom headers, OAuth), like custom connectors in
 * Claude. Every agent of the workspace gets their tools. OAuth sign-ins
 * happen on the server's own page; the browser comes back here with
 * `?connector=<id>&connected=1` or `?connectorError=…`.
 */
export function ConnectorsSettings() {
  const { workspace } = useWorkspaces();
  const apiBase = workspace ? `/api/workspaces/${workspace.slug}/connectors` : null;
  const [info, setInfo] = useState<ConnectorsInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The dialog: a new connector, or the one being edited. */
  const [editing, setEditing] = useState<ConnectorInfo | "new" | null>(null);
  const [deleting, setDeleting] = useState<ConnectorInfo | null>(null);
  /** What runs for which connector: a button's spinner. */
  const [busy, setBusy] = useState<{ id: string; action: "check" | "connect" | "toggle" | "delete" | "tools" } | null>(null);

  useEffect(() => {
    if (!apiBase) return;
    let cancelled = false;
    request<ConnectorsInfo>(apiBase).then(
      (loaded) => {
        if (cancelled) return;
        setInfo(loaded);
        setLoading(false);
        // Back from a server's sign-in page.
        const back = takeSearchParams(["connector", "connected", "connectorError"]);
        const name = loaded.connectors.find((connector) => connector.id === back.connector)?.name ?? "the connector";
        if (back.connectorError) setError(back.connectorError);
        else if (back.connected) setNotice(`Signed in to ${name}. Every agent of this workspace gets its tools from its next run.`);
      },
      (err) => {
        if (cancelled) return;
        setError(message(err, "Could not load the connectors."));
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [apiBase]);

  /** Put a connector the API answered with in the list. */
  const replace = useCallback((connector: ConnectorInfo) => {
    setInfo((current) => {
      if (!current) return current;
      const known = current.connectors.some((item) => item.id === connector.id);
      return {
        ...current,
        connectors: known
          ? current.connectors.map((item) => (item.id === connector.id ? connector : item))
          : [...current.connectors, connector],
      };
    });
  }, []);

  /** Reload everything: which tools are a tool of their own depends on every connector. */
  const reload = useCallback(async () => {
    if (!apiBase) return;
    try {
      setInfo(await request<ConnectorsInfo>(apiBase));
    } catch (err) {
      setError(message(err, "Could not load the connectors."));
    }
  }, [apiBase]);

  const run = async (connector: ConnectorInfo, action: NonNullable<typeof busy>["action"], work: () => Promise<void>) => {
    setBusy({ id: connector.id, action });
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (err) {
      setError(message(err, "Something went wrong."));
    } finally {
      setBusy(null);
    }
  };

  const signIn = (connector: ConnectorInfo) =>
    run(connector, "connect", async () => {
      const { authorizationUrl } = await request<ConnectorConnectResponse>(`${apiBase}/${connector.id}/connect`, { method: "POST" });
      // The server's sign-in page; it sends the browser back here.
      window.location.assign(authorizationUrl);
    });

  const check = (connector: ConnectorInfo) =>
    run(connector, "check", async () => {
      const checked = await request<ConnectorInfo>(`${apiBase}/${connector.id}/check`, { method: "POST" });
      await reload();
      if (checked.status === "ready" && !checked.lastError) {
        setNotice(`${checked.name} answered: ${checked.tools.length} tool${checked.tools.length === 1 ? "" : "s"}.`);
      }
    });

  const update = (connector: ConnectorInfo, action: "toggle" | "tools", body: ConnectorUpdateRequest) =>
    run(connector, action, async () => {
      replace(await request<ConnectorInfo>(`${apiBase}/${connector.id}`, { method: "PATCH", body: JSON.stringify(body) }));
      await reload();
    });

  const remove = (connector: ConnectorInfo) =>
    run(connector, "delete", async () => {
      await request<void>(`${apiBase}/${connector.id}`, { method: "DELETE" });
      setDeleting(null);
      setNotice(`Removed ${connector.name}. Runs that start from now on don't get its tools.`);
      await reload();
    });

  /** The dialog saved: show the result, and go sign in when that is next. */
  const saved = async (connector: ConnectorInfo, created: boolean) => {
    setEditing(null);
    replace(connector);
    await reload();
    if (connector.status === "needs_sign_in" || (connector.status === "expired" && connector.auth.type === "oauth")) {
      if (created) await signIn(connector);
      else setNotice(`Saved. Sign in to ${connector.name} so agents get its tools.`);
      return;
    }
    if (connector.status === "ready") {
      setNotice(
        `${created ? "Added" : "Saved"} ${connector.name}: ${connector.tools.length} tool${connector.tools.length === 1 ? "" : "s"}. Every agent of this workspace gets them from its next run.`
      );
    }
  };

  const directTotal = info?.connectors.reduce((sum, connector) => sum + connector.tools.filter((tool) => tool.toolName).length, 0) ?? 0;

  return (
    <>
      <SettingsPageHeader slug="connectors">
        <Button disabled={!info} onClick={() => setEditing("new")} size="sm">
          <PlusIcon />
          Add connector
        </Button>
      </SettingsPageHeader>

      {error && (
        <div className="mb-6 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
        </div>
      )}
      {notice && (
        <p aria-live="polite" className="mb-6 rounded-lg border bg-muted/40 p-3 text-sm">
          {notice}
        </p>
      )}

      {loading || !info ? (
        loading && (
          <p className="flex items-center gap-2 text-muted-foreground text-sm">
            <Spinner />
            Loading the connectors…
          </p>
        )
      ) : (
        <div className="space-y-6">
          <p className="text-muted-foreground text-sm">
            Connect any remote MCP server (Streamable HTTP or SSE) with the credentials it needs. Every manager, subagent,
            task session and workflow node of this workspace gets its tools, on every runtime. ApexBuild calls the
            servers itself: credentials are encrypted at rest and never reach a sandbox. One call has up to{" "}
            {info.callSeconds} s.
          </p>

          {info.connectors.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed p-10 text-center">
              <PlugZapIcon className="size-8 text-muted-foreground" />
              <div className="space-y-1">
                <p className="font-medium text-sm">No connectors yet</p>
                <p className="max-w-md text-muted-foreground text-sm">
                  Add Linear, Notion, Sentry, Stripe, your own API&apos;s MCP server, or any other remote MCP server, and
                  agents can use its tools.
                </p>
              </div>
              <Button onClick={() => setEditing("new")} size="sm" variant="outline">
                <PlusIcon />
                Add connector
              </Button>
            </div>
          ) : (
            <ul className="space-y-3">
              {info.connectors.map((connector) => (
                <ConnectorCard
                  busy={busy?.id === connector.id ? busy.action : null}
                  connector={connector}
                  disabled={busy !== null}
                  key={connector.id}
                  onCheck={() => void check(connector)}
                  onDelete={() => setDeleting(connector)}
                  onEdit={() => setEditing(connector)}
                  onSignIn={() => void signIn(connector)}
                  onToggle={(enabled) => void update(connector, "toggle", { enabled })}
                  onTools={(disabledTools) => void update(connector, "tools", { disabledTools })}
                />
              ))}
            </ul>
          )}

          {directTotal >= info.maxDirectTools && (
            <p className="flex items-start gap-1.5 text-amber-700 text-xs dark:text-amber-400">
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
              Runs get at most {info.maxDirectTools} connector tools of their own; agents reach the rest with
              call_connector_tool. Turn off tools agents don&apos;t need to give the others their own.
            </p>
          )}
          <p className="text-muted-foreground text-xs">
            OAuth servers send the browser back to <code className="font-mono">{info.callbackUrl}</code>: register it as
            the redirect URI when a server needs a client of your own.
            {info.allowPrivate ? " This server lets connectors reach private networks and plain http." : ""}
          </p>
        </div>
      )}

      <Dialog onOpenChange={(open) => !open && setEditing(null)} open={editing !== null}>
        {editing !== null && info && apiBase && (
          <ConnectorDialog
            apiBase={apiBase}
            callbackUrl={info.callbackUrl}
            connector={editing === "new" ? null : editing}
            onSaved={(connector, created) => void saved(connector, created)}
          />
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setDeleting(null)} open={deleting !== null}>
        {deleting && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove {deleting.name}?</DialogTitle>
              <DialogDescription>
                ApexBuild forgets the server and its credentials{deleting.auth.type === "oauth" ? ", and asks it to revoke the sign-in" : ""}.
                Runs that start from now on don&apos;t get its tools.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button disabled={busy !== null} onClick={() => void remove(deleting)} variant="destructive">
                {busy?.action === "delete" && <Spinner />}Remove
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

/** One connector: its status, what to do about it, and its tools. */
function ConnectorCard({
  connector,
  busy,
  disabled,
  onCheck,
  onEdit,
  onDelete,
  onSignIn,
  onToggle,
  onTools,
}: {
  connector: ConnectorInfo;
  busy: "check" | "connect" | "toggle" | "delete" | "tools" | null;
  disabled: boolean;
  onCheck: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onSignIn: () => void;
  onToggle: (enabled: boolean) => void;
  onTools: (disabledTools: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const status = STATUS[connector.status];
  const oauth = connector.auth.type === "oauth";
  const enabledTools = connector.tools.filter((tool) => tool.enabled);
  const own = connector.tools.filter((tool) => tool.toolName).length;
  const off = connector.tools.filter((tool) => !tool.enabled).map((tool) => tool.name);
  const setTool = (name: string, enabled: boolean) =>
    onTools(enabled ? off.filter((tool) => tool !== name) : [...off, name]);

  return (
    <li className="rounded-lg border">
      <div className="space-y-2 p-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{connector.name}</span>
              <Badge variant={status.variant}>
                {connector.status === "ready" && <CircleCheckIcon className="text-emerald-600 dark:text-emerald-400" />}
                {status.label}
              </Badge>
              <Badge className="font-mono" variant="outline">
                {connector.slug}__*
              </Badge>
            </div>
            <p className="truncate font-mono text-muted-foreground text-xs" title={connector.url}>
              {connector.url}
            </p>
            <p className="text-muted-foreground text-xs">
              {CONNECTOR_AUTH_LABELS[connector.auth.type]}
              {connector.headers.length > 0 && ` · ${connector.headers.length} custom header${connector.headers.length === 1 ? "" : "s"}`}
              {connector.server?.name && ` · ${connector.server.name}${connector.server.version ? ` ${connector.server.version}` : ""}`}
              {connector.resolvedTransport && ` · ${connector.resolvedTransport === "sse" ? "SSE" : "Streamable HTTP"}`}
              {oauth && connector.connectedBy && ` · signed in by ${connector.connectedBy.name || connector.connectedBy.email}`}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <label className="mr-1 flex items-center gap-1.5 text-xs">
              <input
                checked={connector.enabled}
                className="size-4 accent-primary"
                disabled={disabled}
                onChange={(event) => onToggle(event.target.checked)}
                type="checkbox"
              />
              {busy === "toggle" ? <Spinner /> : "On"}
            </label>
            {oauth && (
              <Button disabled={disabled} onClick={onSignIn} size="sm" variant={connector.status === "ready" ? "outline" : "default"}>
                {busy === "connect" ? <Spinner /> : <LogInIcon />}
                {connector.status === "needs_sign_in" ? "Sign in" : "Sign in again"}
              </Button>
            )}
            {!(oauth && connector.status === "needs_sign_in") && (
              <Button disabled={disabled} onClick={onCheck} size="sm" variant="outline">
                {busy === "check" ? <Spinner /> : <RefreshCwIcon />}Check
              </Button>
            )}
            <Button aria-label={`Edit ${connector.name}`} disabled={disabled} onClick={onEdit} size="icon-sm" variant="ghost">
              <PencilIcon />
            </Button>
            <Button aria-label={`Remove ${connector.name}`} disabled={disabled} onClick={onDelete} size="icon-sm" variant="ghost">
              <Trash2Icon />
            </Button>
          </div>
        </div>

        {connector.description && <p className="text-sm">{connector.description}</p>}
        {connector.pending && (
          <p className="text-muted-foreground text-xs">
            {connector.pending.by ?? "An admin"} started a sign-in that hasn&apos;t come back yet.
          </p>
        )}
        {connector.lastError && (
          <p className="flex items-start gap-1.5 text-amber-700 text-xs dark:text-amber-400">
            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
            {connector.lastError}
          </p>
        )}

        {connector.tools.length > 0 && (
          <button
            aria-expanded={open}
            className="flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
            onClick={() => setOpen(!open)}
            type="button"
          >
            <ChevronDownIcon className={`size-3.5 transition-transform ${open ? "" : "-rotate-90"}`} />
            {enabledTools.length} of {connector.tools.length} tool{connector.tools.length === 1 ? "" : "s"} on
            {connector.status === "ready" && `, ${own} as tools of their own`}
            {connector.checkedAt && ` · checked ${new Date(connector.checkedAt).toLocaleString()}`}
            {busy === "tools" && <Spinner />}
          </button>
        )}
      </div>

      {open && connector.tools.length > 0 && (
        <div className="border-t">
          <div className="flex items-center gap-2 px-4 py-2 text-xs">
            <Button disabled={disabled || !off.length} onClick={() => onTools([])} size="xs" variant="ghost">
              Turn all on
            </Button>
            <Button
              disabled={disabled || off.length === connector.tools.length}
              onClick={() => onTools(connector.tools.map((tool) => tool.name))}
              size="xs"
              variant="ghost"
            >
              Turn all off
            </Button>
          </div>
          <ul className="max-h-96 divide-y overflow-y-auto border-t">
            {connector.tools.map((tool) => (
              <li className="flex items-start gap-3 px-4 py-2" key={tool.name}>
                <input
                  aria-label={`Let agents use ${tool.name}`}
                  checked={tool.enabled}
                  className="mt-0.5 size-4 shrink-0 accent-primary"
                  disabled={disabled}
                  onChange={(event) => setTool(tool.name, event.target.checked)}
                  type="checkbox"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs">{tool.name}</span>
                    {tool.readOnly && <Badge variant="outline">Read-only</Badge>}
                    {tool.destructive && <Badge variant="destructive">May delete</Badge>}
                    {tool.enabled && connector.status === "ready" && !tool.toolName && (
                      <span className="text-muted-foreground text-xs">through call_connector_tool</span>
                    )}
                  </div>
                  {(tool.title || tool.description) && (
                    <p className="line-clamp-2 text-muted-foreground text-xs">
                      {tool.title && tool.title !== tool.name ? `${tool.title}: ` : ""}
                      {tool.description}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

/** A custom header in the form: an existing one keeps its value when left empty. */
type HeaderRow = { key: number; name: string; value: string; saved: boolean };

/** Add or edit a connector. */
function ConnectorDialog({
  apiBase,
  callbackUrl,
  connector,
  onSaved,
}: {
  apiBase: string;
  callbackUrl: string;
  connector: ConnectorInfo | null;
  onSaved: (connector: ConnectorInfo, created: boolean) => void;
}) {
  const [name, setName] = useState(connector?.name ?? "");
  const [url, setUrl] = useState(connector?.url ?? "");
  const [slug, setSlug] = useState(connector?.slug ?? "");
  const [transport, setTransport] = useState<ConnectorTransport>(connector?.transport ?? "auto");
  const [description, setDescription] = useState(connector?.description ?? "");
  const [type, setType] = useState<ConnectorAuthType>(connector?.auth.type ?? "bearer");
  const [headerName, setHeaderName] = useState(connector?.auth.headerName ?? "X-API-Key");
  const [username, setUsername] = useState(connector?.auth.username ?? "");
  const [queryParam, setQueryParam] = useState(connector?.auth.queryParam ?? "api_key");
  const [clientId, setClientId] = useState(connector?.auth.clientId ?? "");
  const [scope, setScope] = useState(connector?.auth.scope ?? "");
  const [tokenUrl, setTokenUrl] = useState(connector?.auth.tokenUrl ?? "");
  const [secrets, setSecrets] = useState<Partial<Record<ConnectorSecretName, string>>>({});
  const [headers, setHeaders] = useState<HeaderRow[]>(
    (connector?.headers ?? []).map((header, index) => ({ key: index, name: header, value: "", saved: true }))
  );
  const [advanced, setAdvanced] = useState(Boolean(connector && (connector.transport !== "auto" || connector.slug !== connectorSlugFrom(connector.name))));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  /** A secret the connector has stored for this auth type: left empty, it stays. */
  const stored = (key: ConnectorSecretName) => Boolean(connector && connector.auth.type === type && connector.secrets[key]);
  const wanted = CONNECTOR_AUTH_SECRETS[type];
  const missing = wanted.required.some((key) => !secrets[key]?.trim() && !stored(key));
  const savedHeaders = useMemo(() => new Set((connector?.headers ?? []).map((header) => header.toLowerCase())), [connector]);

  const secretInput = (key: ConnectorSecretName, label: string, hint?: string) => (
    <Field hint={hint} id={`connector-${key}`} label={label}>
      <Input
        autoComplete="off"
        id={`connector-${key}`}
        onChange={(event) => setSecrets({ ...secrets, [key]: event.target.value })}
        placeholder={stored(key) ? "Saved: leave empty to keep it" : undefined}
        type="password"
        value={secrets[key] ?? ""}
      />
    </Field>
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    const auth = {
      type,
      ...(type === "header" && { headerName: headerName.trim() }),
      ...(type === "basic" && { username: username.trim() }),
      ...(type === "query" && { queryParam: queryParam.trim() }),
      ...((type === "oauth" || type === "client_credentials") && { clientId: clientId.trim(), scope: scope.trim() }),
      ...(type === "client_credentials" && { tokenUrl: tokenUrl.trim() }),
    };
    const body: ConnectorCreateRequest = {
      name: name.trim(),
      url: url.trim(),
      ...(slug.trim() && { slug: slug.trim() }),
      transport,
      description: description.trim(),
      auth,
      secrets: Object.fromEntries(Object.entries(secrets).filter(([, value]) => value?.trim())),
      headers: headers
        .filter((header) => header.name.trim())
        .map((header) => ({ name: header.name.trim(), ...(header.value.trim() && { value: header.value.trim() }) })),
    };
    try {
      const result = connector
        ? await request<ConnectorInfo>(`${apiBase}/${connector.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : await request<ConnectorInfo>(apiBase, { method: "POST", body: JSON.stringify(body) });
      onSaved(result, !connector);
    } catch (err) {
      setError(message(err, "Could not save the connector."));
      setSaving(false);
    }
  };

  const copyCallback = async () => {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      // The URL is shown; copying is a convenience.
    }
  };

  return (
    <DialogContent className="sm:max-w-xl">
      <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
        <DialogHeader>
          <DialogTitle>{connector ? `Edit ${connector.name}` : "Add a connector"}</DialogTitle>
          <DialogDescription>
            A remote MCP server and how ApexBuild authenticates to it. Secrets are encrypted and never shown again.
          </DialogDescription>
        </DialogHeader>

        <Field id="connector-name" label="Name">
          <Input
            autoFocus
            id="connector-name"
            maxLength={CONNECTOR_LIMITS.nameMax}
            onChange={(event) => setName(event.target.value)}
            placeholder="Linear"
            required
            value={name}
          />
        </Field>
        <Field hint="The server's MCP endpoint, e.g. https://mcp.example.com/mcp or …/sse." id="connector-url" label="Server URL">
          <Input
            id="connector-url"
            maxLength={CONNECTOR_LIMITS.urlMax}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://mcp.example.com/mcp"
            required
            type="url"
            value={url}
          />
        </Field>

        <Field id="connector-auth" label="Authentication">
          <Select
            items={AUTH_ITEMS}
            onValueChange={(value) => {
              if (typeof value === "string") setType(value as ConnectorAuthType);
            }}
            value={type}
          >
            <SelectTrigger aria-label="Authentication" className="w-full" id="connector-auth">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AUTH_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>

        {type === "none" && (
          <p className="-mt-2 text-muted-foreground text-xs">No credential, or only the custom headers below.</p>
        )}
        {type === "bearer" &&
          secretInput("token", "Token", "An API key or personal access token, sent as Authorization: Bearer <token>.")}
        {type === "header" && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="connector-header-name" label="Header">
              <Input id="connector-header-name" onChange={(event) => setHeaderName(event.target.value)} required value={headerName} />
            </Field>
            {secretInput("headerValue", "API key")}
          </div>
        )}
        {type === "basic" && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="connector-username" label="User name">
              <Input autoComplete="off" id="connector-username" onChange={(event) => setUsername(event.target.value)} required value={username} />
            </Field>
            {secretInput("password", "Password", "Optional for APIs that take the key as the user name.")}
          </div>
        )}
        {type === "query" && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field hint="Added to every request: ?api_key=…" id="connector-query" label="Query parameter">
              <Input id="connector-query" onChange={(event) => setQueryParam(event.target.value)} required value={queryParam} />
            </Field>
            {secretInput("queryValue", "API key")}
          </div>
        )}
        {type === "oauth" && (
          <div className="grid gap-4 rounded-lg border bg-muted/30 p-3">
            <p className="text-muted-foreground text-xs">
              After saving, you sign in on the server&apos;s own page. ApexBuild registers itself with servers that allow it;
              for the others, register an OAuth app with the redirect URI below and enter its client ID (and secret).
            </p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded bg-background px-2 py-1 font-mono text-xs">{callbackUrl}</code>
              <Button onClick={() => void copyCallback()} size="xs" type="button" variant="outline">
                <CopyIcon />
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id="connector-client-id" label="Client ID (optional)">
                <Input autoComplete="off" id="connector-client-id" onChange={(event) => setClientId(event.target.value)} value={clientId} />
              </Field>
              {secretInput("clientSecret", "Client secret (optional)")}
            </div>
            <Field hint="Space-separated; the server's own when empty." id="connector-scope" label="Scopes (optional)">
              <Input id="connector-scope" onChange={(event) => setScope(event.target.value)} value={scope} />
            </Field>
          </div>
        )}
        {type === "client_credentials" && (
          <div className="grid gap-4 rounded-lg border bg-muted/30 p-3">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id="connector-cc-id" label="Client ID">
                <Input autoComplete="off" id="connector-cc-id" onChange={(event) => setClientId(event.target.value)} required value={clientId} />
              </Field>
              {secretInput("clientSecret", "Client secret")}
            </div>
            <Field hint="Found from the server's OAuth metadata when empty." id="connector-token-url" label="Token URL (optional)">
              <Input id="connector-token-url" onChange={(event) => setTokenUrl(event.target.value)} type="url" value={tokenUrl} />
            </Field>
            <Field id="connector-cc-scope" label="Scopes (optional)">
              <Input id="connector-cc-scope" onChange={(event) => setScope(event.target.value)} value={scope} />
            </Field>
          </div>
        )}

        <div className="grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-sm">Custom headers</span>
            <Button
              disabled={headers.length >= CONNECTOR_LIMITS.headers}
              onClick={() => setHeaders([...headers, { key: Date.now(), name: "", value: "", saved: false }])}
              size="xs"
              type="button"
              variant="outline"
            >
              <PlusIcon />
              Add header
            </Button>
          </div>
          {headers.length === 0 ? (
            <p className="text-muted-foreground text-xs">Sent with every request to the server, e.g. X-Workspace-Id. Values are kept secret.</p>
          ) : (
            headers.map((header, index) => (
              <div className="flex items-center gap-2" key={header.key}>
                <Input
                  aria-label="Header name"
                  className="w-2/5 font-mono"
                  onChange={(event) =>
                    setHeaders(headers.map((item, at) => (at === index ? { ...item, name: event.target.value } : item)))
                  }
                  placeholder="X-Header"
                  value={header.name}
                />
                <Input
                  aria-label={`Value of ${header.name || "the header"}`}
                  autoComplete="off"
                  className="flex-1"
                  onChange={(event) =>
                    setHeaders(headers.map((item, at) => (at === index ? { ...item, value: event.target.value } : item)))
                  }
                  placeholder={header.saved && savedHeaders.has(header.name.trim().toLowerCase()) ? "Saved: leave empty to keep it" : "Value"}
                  type="password"
                  value={header.value}
                />
                <Button
                  aria-label="Remove header"
                  onClick={() => setHeaders(headers.filter((_, at) => at !== index))}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <XIcon />
                </Button>
              </div>
            ))
          )}
        </div>

        <Field hint="Shown to agents with the connector's tools: when to use it, which project or account it reaches." id="connector-description" label="Notes for agents (optional)">
          <Textarea
            id="connector-description"
            maxLength={CONNECTOR_LIMITS.descriptionMax}
            onChange={(event) => setDescription(event.target.value)}
            rows={2}
            value={description}
          />
        </Field>

        <button
          aria-expanded={advanced}
          className="flex items-center gap-1 justify-self-start text-muted-foreground text-xs hover:text-foreground"
          onClick={() => setAdvanced(!advanced)}
          type="button"
        >
          <ChevronDownIcon className={`size-3.5 transition-transform ${advanced ? "" : "-rotate-90"}`} />
          Advanced
        </button>
        {advanced && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              hint={`Agents call its tools ${(slug.trim() || connectorSlugFrom(name || "connector"))}__<tool>.`}
              id="connector-slug"
              label="Tool prefix"
            >
              <Input
                id="connector-slug"
                maxLength={CONNECTOR_LIMITS.slugMax}
                onChange={(event) => setSlug(event.target.value.toLowerCase())}
                placeholder={connectorSlugFrom(name || "connector")}
                value={slug}
              />
            </Field>
            <Field id="connector-transport" label="Transport">
              <Select
                items={TRANSPORT_ITEMS}
                onValueChange={(value) => {
                  if (typeof value === "string") setTransport(value as ConnectorTransport);
                }}
                value={transport}
              >
                <SelectTrigger aria-label="Transport" className="w-full" id="connector-transport">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRANSPORT_ITEMS.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
        )}

        {error && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button disabled={saving || !name.trim() || !url.trim() || missing} type="submit">
            {saving && <Spinner />}
            {connector ? "Save" : type === "oauth" ? "Add and sign in" : "Add connector"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <label className="font-medium text-sm" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
    </div>
  );
}
