import {
  CheckIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { type FormEvent, useCallback, useEffect, useState } from "react";

import { SettingsGroup, SettingsPageHeader, SettingsRow } from "@/components/settings/settings-page";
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
import {
  DEFAULT_GIT_AUTHOR_EMAIL,
  GIT_AUTHOR_EMAIL_LIMIT,
  GIT_AUTHOR_NAME_LIMIT,
  type GitAuthor,
  type GitCredential,
  type GitHubAppInstallation,
  type GitHubAppResponse,
  type GitHubAppSummary,
  type GitHubConnectChoices,
} from "@apex/protocol/git";

import { useCurrentUser } from "../auth/current-user-provider";
import { CreateGitHubAppForm } from "../github-app/github-app-settings";
import { takeSearchParams } from "../github-app/github-redirects";

/** Where the browser starts connecting GitHub: the user's own git access. */
const CONNECT_URL = "/api/account/github/connect";
/** The same connect route for a page (the welcome setup) it should return to. */
const connectUrl = (returnTo: string) => `${CONNECT_URL}?returnTo=${encodeURIComponent(returnTo)}`;

const defaultUsername = (host: string) => {
  const normalized = host.trim().toLowerCase();
  if (normalized === "github.com") return "x-access-token";
  if (normalized === "gitlab.com") return "oauth2";
  return "git";
};

const lastUsed = (credential: GitCredential) =>
  credential.lastUsedAt ? `last used ${new Date(credential.lastUsedAt).toLocaleDateString()}` : "never used";

const reach = (credential: GitCredential) =>
  credential.repositories === 1 ? "1 repository" : `${credential.repositories} repositories`;

/** What adding a credential connected, for the notice. */
const connectedNotice = (name: string, connected: number) =>
  connected
    ? `${name} now reaches ${connected === 1 ? "1 repository" : `${connected} repositories`} of your workspaces.`
    : `${name} reaches none of your workspaces' repositories yet. Connect them from each workspace's Repositories settings.`;

/**
 * Settings → Git access: the signed-in user's own GitHub connections and
 * access tokens, and the author of their commits (docs/user-git-access.md).
 * Every run of theirs — chats, the tasks they work on, their subagents, the
 * workflows they execute — reaches repositories only with these, in every
 * workspace; the workspace decides which repositories there are.
 */
export function GitAccessSettings({
  embedded = false,
  onConfiguredChange,
  onReturn,
  returnTo = "/settings/git-access",
}: {
  /** Skip the section's own heading, when another page embeds it. */
  embedded?: boolean;
  /** Whether the user has at least one git credential, once loaded or changed. */
  onConfiguredChange?: (configured: boolean) => void;
  /** The user is back from GitHub, and the page shows the answer. Stable. */
  onReturn?: () => void;
  /** Where the GitHub round trip lands: this page or the welcome setup. */
  returnTo?: string;
} = {}) {
  const { user } = useCurrentUser();
  const connectHref = connectUrl(returnTo);
  const [githubApp, setGitHubApp] = useState<GitHubAppSummary | null>(null);
  const [credentials, setCredentials] = useState<GitCredential[]>([]);
  const [developmentKey, setDevelopmentKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [credentialDialog, setCredentialDialog] = useState<GitCredential | null | undefined>(undefined);
  const [chooserOpen, setChooserOpen] = useState(false);
  const [creatingApp, setCreatingApp] = useState(false);
  const [returned, setReturned] = useState(false);
  const [deleting, setDeleting] = useState<GitCredential | null>(null);

  const fetchAll = useCallback(
    () =>
      Promise.all([
        request<{ credentials: GitCredential[]; developmentKey?: boolean }>("/api/account/git-credentials"),
        request<GitHubAppResponse>("/api/github-app"),
      ]),
    []
  );

  const load = useCallback(async () => {
    setError(null);
    try {
      const [credentialsRes, appRes] = await fetchAll();
      setGitHubApp(appRes.app);
      setCredentials(credentialsRes.credentials);
      setDevelopmentKey(!!credentialsRes.developmentKey);
      onConfiguredChange?.(credentialsRes.credentials.length > 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load your git access.");
    } finally {
      setLoading(false);
    }
  }, [fetchAll, onConfiguredChange]);

  useEffect(() => {
    let cancelled = false;
    fetchAll().then(
      ([credentialsRes, appRes]) => {
        if (cancelled) return;
        setGitHubApp(appRes.app);
        setCredentials(credentialsRes.credentials);
        setDevelopmentKey(!!credentialsRes.developmentKey);
        onConfiguredChange?.(credentialsRes.credentials.length > 0);
        setError(null);
        setLoading(false);

        // Back from GitHub: choose the installation to connect, or show why not.
        const { github, githubApp: created, githubError } = takeSearchParams(["github", "githubApp", "githubError"]);
        if (githubError) setError(githubError);
        if (github === "choose" && appRes.app) setChooserOpen(true);
        if (created === "created" && appRes.app) {
          setNotice(`Created ${appRes.app.name}. Now connect GitHub, and choose the repositories your agents work on.`);
        }
        if (github || created || githubError) setReturned(true);
      },
      (err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load your git access.");
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [fetchAll, onConfiguredChange]);

  useEffect(() => {
    if (returned) onReturn?.();
  }, [returned, onReturn]);

  /** Read a GitHub connection's installation from GitHub again. */
  const checkInstallation = async (credential: GitCredential) => {
    setBusy(credential.id);
    setError(null);
    setNotice(null);
    try {
      const { credential: updated } = await request<{ credential: GitCredential }>(
        `/api/account/git-credentials/${credential.id}`,
        { method: "PATCH", body: JSON.stringify({ refresh: true }) }
      );
      setCredentials((rows) => rows.map((row) => (row.id === updated.id ? updated : row)));
      const installation = updated.githubInstallation;
      setNotice(
        installation
          ? `${updated.name}: ${installation.repositorySelection === "all" ? "all" : "selected"} repositories of ${installation.account}${installation.suspended ? ", suspended" : ""}; reaches ${reach(updated)} of your workspaces.`
          : `Checked ${updated.name}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not check the GitHub connection.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(deleting.id);
    setError(null);
    setNotice(null);
    try {
      await request<void>(`/api/account/git-credentials/${deleting.id}`, { method: "DELETE" });
      setNotice(
        deleting.kind === "github-app" ? `Disconnected ${deleting.name}.` : `Deleted the access token ${deleting.name}.`
      );
      setDeleting(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete it.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {!embedded && <SettingsPageHeader slug="git-access" />}
      {developmentKey && (
        <div className="mb-8 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <p>
            Tokens are encrypted with the development key. Set <code className="font-mono">APEX_SECRETS_KEY</code>{" "}
            before storing real tokens.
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
          Loading your git access…
        </p>
      ) : (
        <div className="space-y-10">
          <SettingsGroup title="GitHub and access tokens">
            <div className="flex flex-wrap items-start gap-3 py-4">
              <div className="min-w-0 flex-1 basis-64">
                <p className="font-medium text-sm">Your git access</p>
                <p className="mt-1 text-muted-foreground text-sm">
                  Your agents clone and push with these, in every workspace you&apos;re in: only the repositories
                  they can reach. Connect GitHub through this server&apos;s GitHub App (agents get a token for one
                  repository at a time, valid for an hour), or add an access token for other hosts. Either can push
                  to any branch it may push to; protect your default branch on the host.
                </p>
                {!githubApp && (
                  <p className="mt-2 text-muted-foreground text-xs">
                    {user.serverAdmin ? (
                      <>
                        This server has no GitHub App yet.{" "}
                        {embedded ? (
                          <button
                            className="underline underline-offset-2"
                            onClick={() => setCreatingApp(true)}
                            type="button"
                          >
                            Create it
                          </button>
                        ) : (
                          <Link className="underline underline-offset-2" href="/settings/github-app">
                            Create it
                          </Link>
                        )}{" "}
                        to connect GitHub.
                      </>
                    ) : (
                      "This server has no GitHub App yet. A server admin can create it in Server settings → GitHub App."
                    )}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 gap-2">
                {githubApp ? (
                  <a className={buttonVariants({ size: "sm" })} href={connectHref}>
                    <PlugIcon />Connect GitHub
                  </a>
                ) : (
                  <Button disabled size="sm" title="This server has no GitHub App yet.">
                    <PlugIcon />Connect GitHub
                  </Button>
                )}
                <Button onClick={() => setCredentialDialog(null)} size="sm" variant="outline">
                  <PlusIcon />Add token
                </Button>
              </div>
            </div>
            {credentials.length === 0 ? (
              <p className="py-5 text-muted-foreground text-sm">
                Nothing connected yet. Until you connect GitHub or add a token, your agents can only clone
                workspaces&apos; public repositories, and can&apos;t push.
              </p>
            ) : (
              credentials.map((credential) =>
                credential.kind === "github-app" ? (
                  <GitHubConnectionRow
                    busy={busy === credential.id}
                    credential={credential}
                    key={credential.id}
                    onCheck={() => void checkInstallation(credential)}
                    onDelete={() => setDeleting(credential)}
                    onEdit={() => setCredentialDialog(credential)}
                  />
                ) : (
                  <div className="flex min-w-0 items-center gap-3 py-4" key={credential.id}>
                    <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-sm">
                        {credential.name}{" "}
                        <span className="font-normal text-muted-foreground">· {credential.host}</span>
                      </p>
                      <p className="truncate text-muted-foreground text-xs">
                        {credential.username} · ••••{credential.tokenHint} · {reach(credential)} · {lastUsed(credential)}
                        {!credential.readable && (
                          <span className="text-destructive"> · Can&apos;t be read with the current key. Replace the token.</span>
                        )}
                      </p>
                    </div>
                    <Button
                      aria-label={`Edit ${credential.name}`}
                      onClick={() => setCredentialDialog(credential)}
                      size="icon-sm"
                      variant="ghost"
                    >
                      <PencilIcon />
                    </Button>
                    <Button
                      aria-label={`Delete ${credential.name}`}
                      onClick={() => setDeleting(credential)}
                      size="icon-sm"
                      variant="ghost"
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                )
              )
            )}
            <div className="space-y-1 py-4 text-muted-foreground text-xs">
              <p>
                <span className="font-medium text-foreground">GitHub tokens:</span> a fine-grained token with access
                to the selected repositories and “Contents: Read and write”. Add “Pull requests: Read and write” to
                open and merge pull requests, and “Issues” or “Actions” for your Director to work with those.
              </p>
              <p>
                <span className="font-medium text-foreground">GitLab:</span> a project or group access token with
                the Developer role and <code className="font-mono">read_repository</code> and{" "}
                <code className="font-mono">write_repository</code>.
              </p>
              <p>
                Adding one connects it to every repository of your workspaces it can read. A repository added later
                is connected for you when one of yours can read it; otherwise connect it from the workspace&apos;s
                Repositories settings.
              </p>
            </div>
          </SettingsGroup>

          {!embedded && <CommitAuthorForm />}
        </div>
      )}

      <Dialog
        onOpenChange={(open) => !open && setCredentialDialog(undefined)}
        open={credentialDialog !== undefined}
      >
        {credentialDialog !== undefined &&
          (credentialDialog?.kind === "github-app" ? (
            <GitHubConnectionForm
              credential={credentialDialog}
              onSaved={async (message) => {
                setCredentialDialog(undefined);
                setNotice(message);
                await load();
              }}
            />
          ) : (
            <CredentialForm
              credential={credentialDialog}
              onSaved={async (message) => {
                setCredentialDialog(undefined);
                setNotice(message);
                await load();
              }}
            />
          ))}
      </Dialog>

      <Dialog onOpenChange={setCreatingApp} open={creatingApp}>
        {creatingApp && (
          <DialogContent className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>Create the GitHub App</DialogTitle>
              <DialogDescription>
                GitHub registers it and hands its key to this server. Then you connect GitHub through it.
              </DialogDescription>
            </DialogHeader>
            <CreateGitHubAppForm returnTo={returnTo} />
          </DialogContent>
        )}
      </Dialog>

      <Dialog onOpenChange={setChooserOpen} open={chooserOpen}>
        {chooserOpen && (
          <GitHubInstallationChooser
            connectHref={connectHref}
            onConnected={async (credential, connected) => {
              setChooserOpen(false);
              setNotice(`Connected ${credential.name}. ${connectedNotice(credential.name, connected)}`);
              await load();
            }}
          />
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setDeleting(null)} open={deleting !== null}>
        {deleting && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {deleting.kind === "github-app" ? "Disconnect" : "Delete"} {deleting.name}?
              </DialogTitle>
              <DialogDescription>
                {(() => {
                  const uses =
                    deleting.repositories === 0
                      ? "None of your workspaces' repositories use it."
                      : `You lose your access to ${reach(deleting)} through it: your agents can no longer push ${deleting.repositories === 1 ? "it" : "them"}, nor clone ${deleting.repositories === 1 ? "it" : "them"} unless public.`;
                  if (deleting.kind !== "github-app") return uses;
                  const installation = deleting.githubInstallation;
                  return `The GitHub App stays installed${installation ? ` on ${installation.account}` : ""}, for anyone else who uses it. ${uses}`;
                })()}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button disabled={busy !== null} onClick={() => void remove()} variant="destructive">
                {busy && <Spinner />}
                {deleting.kind === "github-app" ? "Disconnect" : "Delete"}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

/** The user's commit identity: one name and email for all their runs, or each agent's own name. */
function CommitAuthorForm() {
  const [saved, setSavedAuthor] = useState<GitAuthor | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = saved !== null && (name !== saved.name || email !== saved.email);

  useEffect(() => {
    const controller = new AbortController();
    request<GitAuthor>("/api/account/git-author", { signal: controller.signal }).then(
      (author) => {
        setSavedAuthor(author);
        setName(author.name);
        setEmail(author.email);
      },
      (err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Could not load the commit author.");
      }
    );
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 2000);
    return () => clearTimeout(timer);
  }, [done]);

  const edit = (apply: () => void) => {
    apply();
    setError(null);
    setDone(false);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      const author = await request<GitAuthor>("/api/account/git-author", {
        method: "PUT",
        body: JSON.stringify({ name, email }),
      });
      setSavedAuthor(author);
      setName(author.name);
      setEmail(author.email);
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the commit author.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <SettingsGroup title="Commit author">
        <SettingsRow
          description="Your agents' commits carry this name, in every workspace. Empty: each agent's own name, like “Manager (ApexBuild)”."
          htmlFor="git-author-name"
          label="Name"
        >
          <Input
            aria-describedby="git-author-name-description"
            disabled={saving || saved === null}
            id="git-author-name"
            maxLength={GIT_AUTHOR_NAME_LIMIT}
            onChange={(event) => edit(() => setName(event.target.value))}
            placeholder="<agent name> (ApexBuild)"
            value={name}
          />
        </SettingsRow>
        <SettingsRow
          description="Use an address your git host knows to link the commits to your account there."
          htmlFor="git-author-email"
          label="Email"
        >
          <Input
            aria-describedby="git-author-email-description"
            disabled={saving || saved === null}
            id="git-author-email"
            maxLength={GIT_AUTHOR_EMAIL_LIMIT}
            onChange={(event) => edit(() => setEmail(event.target.value))}
            placeholder={DEFAULT_GIT_AUTHOR_EMAIL}
            type="email"
            value={email}
          />
        </SettingsRow>
        <div className="flex items-center justify-end gap-3 py-4">
          <p aria-live="polite" className="min-w-0 flex-1 text-sm">
            {error ? (
              <span className="text-destructive" role="alert">{error}</span>
            ) : done && !dirty ? (
              <span className="flex items-center gap-2">
                <CheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" />Saved. Runs that start from now on use it.
              </span>
            ) : null}
          </p>
          {dirty && (
            <Button
              disabled={saving}
              onClick={() =>
                edit(() => {
                  setName(saved.name);
                  setEmail(saved.email);
                })
              }
              size="sm"
              type="button"
              variant="ghost"
            >
              Discard
            </Button>
          )}
          <Button disabled={saving || !dirty} size="sm" type="submit">
            {saving && <Spinner />}{saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </SettingsGroup>
    </form>
  );
}

/** One of the user's connections to an installation of the server's GitHub App. */
function GitHubConnectionRow({
  credential,
  busy,
  onCheck,
  onEdit,
  onDelete,
}: {
  credential: GitCredential;
  busy: boolean;
  onCheck: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const installation = credential.githubInstallation;
  return (
    <div className="flex min-w-0 items-center gap-3 py-4">
      <PlugIcon className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-sm">
          {credential.name} <span className="font-normal text-muted-foreground">· GitHub App</span>
        </p>
        <p className="truncate text-muted-foreground text-xs">
          {!credential.readable || !installation ? (
            <span className="text-destructive">
              The server&apos;s GitHub App is gone or its key can&apos;t be read. A server admin can check Settings →
              GitHub App.
            </span>
          ) : installation.suspended ? (
            <span className="text-destructive">Suspended on {installation.account}. Unsuspend it on GitHub.</span>
          ) : (
            <>
              {installation.repositorySelection === "all" ? "All repositories" : "Selected repositories"} of{" "}
              {installation.account} · {reach(credential)} · {lastUsed(credential)}
              {installation.allowWorkflowChanges && " · may change workflows"}
            </>
          )}
        </p>
      </div>
      {installation && (
        <a
          aria-label={`Choose ${installation.account}'s repositories on GitHub`}
          className={buttonVariants({ size: "icon-sm", variant: "ghost" })}
          href={installation.manageUrl}
          rel="noreferrer"
          target="_blank"
          title="Manage on GitHub: choose its repositories"
        >
          <ExternalLinkIcon />
        </a>
      )}
      <Button
        aria-label={`Check ${credential.name} on GitHub`}
        disabled={busy}
        onClick={onCheck}
        size="icon-sm"
        title="Check the installation again, and connect repositories it now reaches"
        variant="ghost"
      >
        {busy ? <Spinner /> : <RefreshCwIcon />}
      </Button>
      <Button aria-label={`Edit ${credential.name}`} onClick={onEdit} size="icon-sm" variant="ghost">
        <PencilIcon />
      </Button>
      <Button aria-label={`Disconnect ${credential.name}`} onClick={onDelete} size="icon-sm" variant="ghost">
        <Trash2Icon />
      </Button>
    </div>
  );
}

type Choices =
  | { status: "loading" }
  | { status: "ready"; choices: GitHubConnectChoices }
  | { status: "error"; error: string };

/**
 * After authorizing on GitHub: the installations of the server's app this
 * user may connect, and a way to install it on another account.
 */
function GitHubInstallationChooser({
  connectHref,
  onConnected,
}: {
  /** The connect route for the page this chooser opened on. */
  connectHref: string;
  onConnected: (credential: GitCredential, connected: number) => Promise<void>;
}) {
  const [state, setState] = useState<Choices>({ status: "loading" });
  const [connecting, setConnecting] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    request<GitHubConnectChoices>("/api/account/github/installations", {
      signal: controller.signal,
    }).then(
      (choices) => setState({ status: "ready", choices }),
      (err) => {
        if (controller.signal.aborted) return;
        setState({ status: "error", error: err instanceof Error ? err.message : "Could not list the installations." });
      }
    );
    return () => controller.abort();
  }, []);

  const connect = async (installation: GitHubAppInstallation) => {
    setConnecting(installation.id);
    setError(null);
    try {
      const { credential, connected } = await request<{ credential: GitCredential; connected: number }>(
        "/api/account/github/installations",
        { method: "POST", body: JSON.stringify({ installationId: installation.id }) }
      );
      await onConnected(credential, connected);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect it.");
      setConnecting(null);
    }
  };

  const installUrl = state.status === "ready" ? state.choices.installUrl : null;

  return (
    <DialogContent className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Connect GitHub</DialogTitle>
        <DialogDescription>
          Choose the GitHub account whose repositories your agents work on. The connection is yours, for every
          workspace you&apos;re in; others who connect the same account share its installation.
        </DialogDescription>
      </DialogHeader>
      {state.status === "loading" ? (
        <p className="flex items-center justify-center gap-2 py-6 text-muted-foreground text-sm">
          <Spinner />
          Listing installations…
        </p>
      ) : state.status === "error" ? (
        <p className="text-destructive text-sm" role="alert">
          {state.error}
        </p>
      ) : state.choices.installations === null ? (
        <p className="text-sm">
          Connecting GitHub expired.{" "}
          <a className="underline underline-offset-2" href={connectHref}>
            Connect GitHub again
          </a>
          .
        </p>
      ) : state.choices.installations.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          The GitHub App isn&apos;t installed on an account you can access yet. Install it on the account that owns
          your repositories.
        </p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {state.choices.installations.map((installation) => (
            <li className="flex min-w-0 items-center gap-3 p-3" key={installation.id}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">
                  {installation.account}{" "}
                  <span className="font-normal text-muted-foreground">
                    · {installation.accountType === "Organization" ? "organization" : "user"}
                  </span>
                </p>
                <p className="truncate text-muted-foreground text-xs">
                  {installation.repositorySelection === "all" ? "All repositories" : "Selected repositories"}
                  {installation.suspended && <span className="text-destructive"> · suspended</span>}
                </p>
              </div>
              {installation.connected ? (
                <span className="shrink-0 text-muted-foreground text-xs">Connected</span>
              ) : (
                <Button
                  disabled={connecting !== null || installation.suspended}
                  onClick={() => void connect(installation)}
                  size="sm"
                >
                  {connecting === installation.id && <Spinner />}Connect
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="text-destructive text-sm" role="alert">
          {error}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>Close</DialogClose>
        {installUrl && (
          <a className={buttonVariants({ variant: "outline" })} href={installUrl}>
            <ExternalLinkIcon />
            Install on an account
          </a>
        )}
      </DialogFooter>
    </DialogContent>
  );
}

/** A GitHub connection's name and whether agents may change workflow files. */
function GitHubConnectionForm({
  credential,
  onSaved,
}: {
  credential: GitCredential;
  onSaved: (message: string) => Promise<void>;
}) {
  const installation = credential.githubInstallation;
  const [name, setName] = useState(credential.name);
  const [allowWorkflowChanges, setAllowWorkflowChanges] = useState(installation?.allowWorkflowChanges ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await request(`/api/account/git-credentials/${credential.id}`, {
        method: "PATCH",
        body: JSON.stringify({ name, allowWorkflowChanges }),
      });
      await onSaved(`Saved ${name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the connection.");
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Edit GitHub connection</DialogTitle>
        <DialogDescription>
          {installation ? (
            <>
              Connected to {installation.account}. Its repositories are chosen{" "}
              <a className="underline underline-offset-2" href={installation.manageUrl} rel="noreferrer" target="_blank">
                on GitHub
              </a>
              .
            </>
          ) : (
            "Its repositories are chosen on GitHub."
          )}
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={submit}>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Name</span>
          <Input maxLength={80} onChange={(event) => setName(event.target.value)} required value={name} />
        </label>
        <label className="flex cursor-pointer gap-3 rounded-lg border p-3 hover:bg-muted/50">
          <input
            checked={allowWorkflowChanges}
            className="mt-0.5 size-4 shrink-0 accent-primary"
            onChange={(event) => setAllowWorkflowChanges(event.currentTarget.checked)}
            type="checkbox"
          />
          <span>
            <span className="block font-medium text-sm">Agents may change workflow files</span>
            <span className="block text-muted-foreground text-xs">
              Your agents&apos; pushes may change <code className="font-mono">.github/workflows</code>. A pushed
              branch that changes a workflow runs it with the repository&apos;s Actions secrets.
            </span>
          </span>
        </label>
        {error && <p className="text-destructive text-sm" role="alert">{error}</p>}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button disabled={saving || !name.trim()} type="submit">
            {saving && <Spinner />}{saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function CredentialForm({
  credential,
  onSaved,
}: {
  credential: GitCredential | null;
  onSaved: (message: string) => Promise<void>;
}) {
  const [name, setName] = useState(credential?.name ?? "");
  const [host, setHost] = useState(credential?.host ?? "github.com");
  const [username, setUsername] = useState(credential?.username ?? defaultUsername("github.com"));
  const [usernameEdited, setUsernameEdited] = useState(!!credential);
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changeHost = (value: string) => {
    setHost(value);
    if (!usernameEdited) setUsername(defaultUsername(value));
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      if (credential) {
        const body: Record<string, unknown> = { name, username };
        if (token.trim()) body.token = token;
        await request(`/api/account/git-credentials/${credential.id}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        await onSaved(`Saved the access token ${name}.`);
      } else {
        const { connected } = await request<{ credential: GitCredential; connected: number }>(
          "/api/account/git-credentials",
          { method: "POST", body: JSON.stringify({ name, host, username, token }) }
        );
        await onSaved(`Added the access token ${name}. ${connectedNotice(name, connected)}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the token.");
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{credential ? "Edit access token" : "Add access token"}</DialogTitle>
        <DialogDescription>
          {credential
            ? "The token is never shown again. Leave it blank to keep the current one."
            : "A GitHub fine-grained token, a GitLab project or group access token, or the like. It is yours: only your agents use it."}
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={submit}>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Name</span>
          <Input
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            placeholder="GitHub (acme)"
            required
            value={name}
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Host</span>
          <Input
            disabled={!!credential}
            onChange={(event) => changeHost(event.target.value)}
            placeholder="github.com"
            required
            value={host}
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">User name</span>
          <Input
            onChange={(event) => {
              setUsernameEdited(true);
              setUsername(event.target.value);
            }}
            required
            value={username}
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{credential ? "New token" : "Token"}</span>
          <Input
            autoComplete="off"
            onChange={(event) => setToken(event.target.value)}
            placeholder={credential ? "Leave blank to keep the current token" : "Paste the token"}
            required={!credential}
            type="password"
            value={token}
          />
        </label>
        {error && <p className="text-destructive text-sm" role="alert">{error}</p>}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button disabled={saving || !name.trim() || !host.trim() || (!credential && !token.trim())} type="submit">
            {saving && <Spinner />}{saving ? "Checking…" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
