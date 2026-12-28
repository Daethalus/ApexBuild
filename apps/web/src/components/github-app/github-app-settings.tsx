import { ExternalLinkIcon, PlugIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";

import { SettingsGroup, SettingsPageHeader } from "@/components/settings/settings-page";
import { Button, buttonVariants } from "@/components/ui/button";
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
import { request } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import type {
  CreateGitHubAppInput,
  GitHubAppManifestForm,
  GitHubAppResponse,
  GitHubAppSummary,
} from "@apex/protocol/git";

import { postManifest, takeSearchParams } from "./github-redirects";

/** GitHub's limit for an app's name. */
const APP_NAME_LIMIT = 34;

/** "ApexBuild <host>", like the server's default. */
function defaultAppName(): string {
  const host = window.location.hostname;
  return (host && host !== "localhost" ? `ApexBuild ${host}` : "ApexBuild").slice(0, APP_NAME_LIMIT).trim();
}

/** Server settings → GitHub App: the one GitHub App this server's people connect GitHub with (Settings → Git access). */
export function GitHubAppSettings() {
  const [data, setData] = useState<GitHubAppResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletedApp, setDeletedApp] = useState<GitHubAppSummary | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await request<GitHubAppResponse>("/api/github-app?installations=1"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the GitHub App.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    request<GitHubAppResponse>("/api/github-app?installations=1").then(
      (response) => {
        if (cancelled) return;
        setData(response);
        setLoading(false);
        // Back from GitHub after creating the app.
        const { githubApp, githubError } = takeSearchParams(["githubApp", "githubError"]);
        if (githubError) setError(githubError);
        if (githubApp === "created" && response.app) {
          setNotice(
            `Created ${response.app.name}. Everyone can now connect GitHub in Settings → Git access.`
          );
        }
      },
      (err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load the GitHub App.");
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const remove = async () => {
    const app = data?.app;
    if (!app) return;
    setDeleting(true);
    setError(null);
    setNotice(null);
    try {
      const { connections } = await request<{ connections: number }>("/api/github-app", { method: "DELETE" });
      setDeleteOpen(false);
      setDeletedApp(app);
      setNotice(
        `Deleted ${app.name} from this server${
          connections ? ` and removed ${connections} GitHub ${connections === 1 ? "connection" : "connections"}` : ""
        }.`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete the GitHub App.");
    } finally {
      setDeleting(false);
    }
  };

  const app = data?.app ?? null;
  const installations = data?.installations ?? [];
  const connected = installations.reduce((sum, installation) => sum + installation.users, 0);

  return (
    <>
      <SettingsPageHeader slug="github-app" />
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
          {deletedApp && (
            <>
              {" "}
              GitHub keeps the app itself:{" "}
              <a className="underline underline-offset-2" href={deletedApp.settingsUrl} rel="noreferrer" target="_blank">
                delete it on GitHub
              </a>
              .
            </>
          )}
        </p>
      )}
      {loading ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading the GitHub App…
        </p>
      ) : !app ? (
        <SettingsGroup title="Create the GitHub App">
          <div className="space-y-4 py-4">
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <p>
                This server has no GitHub App, so people can only reach GitHub with access tokens. Create one:
                GitHub registers it and hands its key to this server.
              </p>
            </div>
            <CreateGitHubAppForm />
          </div>
        </SettingsGroup>
      ) : (
        <div className="space-y-10">
          <SettingsGroup title="App">
            <div className="flex min-w-0 flex-wrap items-center gap-3 py-4">
              <PlugIcon className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">
                  {app.name} <span className="font-normal text-muted-foreground">· {app.slug}</span>
                </p>
                <p className="truncate text-muted-foreground text-xs">
                  Owned by {app.owner} ·{" "}
                  {app.public ? "any GitHub account can install it" : `only ${app.owner} can install it`}
                </p>
              </div>
              <a
                className={buttonVariants({ size: "sm", variant: "outline" })}
                href={app.settingsUrl}
                rel="noreferrer"
                target="_blank"
              >
                <ExternalLinkIcon />
                Settings on GitHub
              </a>
            </div>
          </SettingsGroup>

          <SettingsGroup title="Installations">
            {data?.installationsError ? (
              <p className="py-5 text-destructive text-sm" role="alert">
                {data.installationsError}
              </p>
            ) : installations.length === 0 ? (
              <p className="py-5 text-muted-foreground text-sm">
                Not installed anywhere yet. People install it from Settings → Git access → Connect GitHub.
              </p>
            ) : (
              installations.map((installation) => (
                <div className="flex min-w-0 items-center gap-3 py-4" key={installation.id}>
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-sm">
                      {installation.account}{" "}
                      <span className="font-normal text-muted-foreground">
                        · {installation.accountType === "Organization" ? "organization" : "user"}
                      </span>
                    </p>
                    <p className="truncate text-muted-foreground text-xs">
                      {installation.repositorySelection === "all" ? "All repositories" : "Selected repositories"} ·{" "}
                      {installation.users === 0
                        ? "nobody connected"
                        : `${installation.users} ${installation.users === 1 ? "person" : "people"} connected`}
                      {installation.suspended && <span className="text-destructive"> · suspended</span>}
                    </p>
                  </div>
                  <a
                    aria-label={`Manage the installation on ${installation.account}`}
                    className={buttonVariants({ size: "icon-sm", variant: "ghost" })}
                    href={installation.manageUrl}
                    rel="noreferrer"
                    target="_blank"
                    title="Manage on GitHub"
                  >
                    <ExternalLinkIcon />
                  </a>
                </div>
              ))
            )}
          </SettingsGroup>

          <SettingsGroup title="Delete">
            <div className="flex items-start gap-3 py-4">
              <div className="min-w-0 flex-1">
                <p className="font-medium text-sm">Delete the GitHub App</p>
                <p className="mt-1 text-muted-foreground text-sm">
                  Uninstalls it from every account and removes everyone&apos;s GitHub connection.
                </p>
              </div>
              <Button onClick={() => setDeleteOpen(true)} size="sm" variant="destructive">
                <Trash2Icon />
                Delete
              </Button>
            </div>
          </SettingsGroup>
        </div>
      )}

      <Dialog onOpenChange={setDeleteOpen} open={deleteOpen}>
        {deleteOpen && app && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete {app.name}?</DialogTitle>
              <DialogDescription>
                ApexBuild uninstalls it from{" "}
                {installations.length === 1 ? installations[0].account : `${installations.length} accounts`} and
                deletes its key.{" "}
                {connected
                  ? `${connected} ${connected === 1 ? "person's connection is" : "people's connections are"} removed, and their agents lose the access it gave them.`
                  : "Nobody is connected to it."}{" "}
                GitHub keeps the app itself; delete it there afterwards.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button disabled={deleting} onClick={() => void remove()} variant="destructive">
                {deleting && <Spinner />}Delete
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

/** Create the server's app: ask who owns it and who may install it, then hand the browser to GitHub. */
export function CreateGitHubAppForm({
  returnTo,
}: {
  /** Where GitHub's answer lands, when that isn't the app's settings. */
  returnTo?: string;
}) {
  const [owner, setOwner] = useState<"organization" | "user">("organization");
  const [organization, setOrganization] = useState("");
  const [name, setName] = useState(defaultAppName);
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [redirecting, setRedirecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = name.trim() !== "" && (owner === "user" || organization.trim() !== "");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (redirecting || !ready) return;
    setRedirecting(true);
    setError(null);
    try {
      const form = await request<GitHubAppManifestForm>("/api/github-app", {
        method: "POST",
        body: JSON.stringify({
          organization: owner === "organization" ? organization : "",
          name,
          public: visibility === "public",
          returnTo,
        } satisfies CreateGitHubAppInput),
      });
      postManifest(form);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start creating the GitHub App.");
      setRedirecting(false);
    }
  };

  const ownerLabel = owner === "organization" ? organization.trim() || "the organization" : "your account";

  return (
    <form className="space-y-4" onSubmit={submit}>
      <Choice
        label="Who owns the app?"
        name="github-app-owner"
        onChange={setOwner}
        options={[
          { value: "organization", label: "An organization", summary: "Usually the one that owns your repositories." },
          { value: "user", label: "My account", summary: "Your personal GitHub account." },
        ]}
        value={owner}
      />
      {owner === "organization" && (
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Organization</span>
          <Input
            maxLength={39}
            onChange={(event) => setOrganization(event.target.value)}
            placeholder="acme"
            required
            value={organization}
          />
          <span className="block text-muted-foreground text-xs">
            As in github.com/acme. You need to own the organization or manage its GitHub Apps.
          </span>
        </label>
      )}
      <label className="block space-y-1 text-sm">
        <span className="font-medium">App name</span>
        <Input maxLength={APP_NAME_LIMIT} onChange={(event) => setName(event.target.value)} required value={name} />
        <span className="block text-muted-foreground text-xs">
          Unique across GitHub. If it&apos;s taken, change it on GitHub before creating the app.
        </span>
      </label>
      <Choice
        label="Who can install it?"
        name="github-app-visibility"
        onChange={setVisibility}
        options={[
          {
            value: "public",
            label: "Any GitHub account",
            summary: "Workspaces can connect repositories of any organization.",
          },
          { value: "private", label: `Only ${ownerLabel}`, summary: "For a server that works with one account." },
        ]}
        value={visibility}
      />
      <p className="text-muted-foreground text-sm">
        GitHub opens to create the app with the permissions agents need. Create it there and you come back
        here.
      </p>
      {error && (
        <p className="text-destructive text-sm" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button disabled={redirecting || !ready} type="submit">
          {redirecting && <Spinner />}
          {redirecting ? "Opening GitHub…" : "Continue to GitHub"}
        </Button>
      </div>
    </form>
  );
}

function Choice<V extends string>({
  label,
  name,
  value,
  options,
  onChange,
}: {
  label: string;
  name: string;
  value: V;
  options: { value: V; label: string; summary: string }[];
  onChange: (value: V) => void;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 font-medium text-sm">{label}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <label
            className={cn(
              "flex cursor-pointer flex-col rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50",
              value === option.value ? "border-primary bg-primary/5" : "hover:bg-muted/50"
            )}
            key={option.value}
          >
            <input
              checked={value === option.value}
              className="sr-only"
              name={name}
              onChange={() => onChange(option.value)}
              type="radio"
              value={option.value}
            />
            <span className="font-medium text-sm">{option.label}</span>
            <span className="text-muted-foreground text-xs">{option.summary}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
