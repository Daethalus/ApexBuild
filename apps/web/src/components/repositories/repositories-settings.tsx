import {
  GitBranchIcon,
  GlobeIcon,
  KeyRoundIcon,
  LinkIcon,
  LockIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  UnlinkIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { SettingsGroup } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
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
import { isWorkspaceAdmin, type Workspace, type WorkspacePatch } from "@/lib/workspaces/types";
import {
  MAX_BRANCH_NAME_CHARS,
  type GitCredential,
  type HostRepository,
  type HostRepositoryList,
  type Repository,
} from "@apex/protocol/git";

import { WorkspacePage } from "../workspaces/workspace-page";
import { useWorkspaces } from "../workspaces/workspaces-provider";

/** Where people keep their own tokens and GitHub connections. */
const GIT_ACCESS_HREF = "/settings/git-access";

/** The host of a repository URL, lowercased, or "" when it can't be read. */
const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
};

/** What the caller's agents can do with a repository, for its row. */
function accessLabel(repository: Repository): { text: string; tone: "ok" | "read" | "none" } {
  if (repository.readOnly) {
    if (repository.access) {
      return {
        text: `Read-only: your agents clone it with ${repository.access.credentialName}, never push`,
        tone: "read",
      };
    }
    if (repository.public) return { text: "Read-only and public: your agents can clone it, not push", tone: "read" };
    return { text: "No access for you: your agents don't see it", tone: "none" };
  }
  if (repository.access) return { text: `Your access: ${repository.access.credentialName}`, tone: "ok" };
  if (repository.public) return { text: "Public: your agents can clone it, not push", tone: "read" };
  return { text: "No access for you: your agents don't see it", tone: "none" };
}

/**
 * Workspace → Repositories: the workspace's git repositories
 * (docs/user-git-access.md). Repositories belong to the workspace — admins
 * add, edit and remove them and decide whether finished work is merged into
 * the default branch — but reaching them is each member's own: every row
 * shows the caller's access, through one of their tokens or GitHub
 * connections (Settings → Git access), and a member's agents only see the
 * repositories they can reach.
 */
export function RepositoriesSettings() {
  const { workspace, role } = useWorkspaces();
  const admin = role !== null && isWorkspaceAdmin(role);
  const [credentials, setCredentials] = useState<GitCredential[]>([]);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [repositoryDialog, setRepositoryDialog] = useState<Repository | null | undefined>(undefined);
  const [accessDialog, setAccessDialog] = useState<Repository | null>(null);
  const [deleting, setDeleting] = useState<Repository | null>(null);

  const fetchAll = useCallback(
    (slug: string) =>
      Promise.all([
        request<{ credentials: GitCredential[] }>("/api/account/git-credentials"),
        request<{ repositories: Repository[] }>(`/api/workspaces/${slug}/repositories`),
      ]),
    []
  );

  const load = useCallback(async () => {
    if (!workspace) return;
    setError(null);
    try {
      const [credentialsRes, repositoriesRes] = await fetchAll(workspace.slug);
      setCredentials(credentialsRes.credentials);
      setRepositories(repositoriesRes.repositories);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load repositories.");
    } finally {
      setLoading(false);
    }
  }, [workspace, fetchAll]);

  useEffect(() => {
    if (!workspace) return;
    let cancelled = false;
    fetchAll(workspace.slug).then(
      ([credentialsRes, repositoriesRes]) => {
        if (cancelled) return;
        setCredentials(credentialsRes.credentials);
        setRepositories(repositoriesRes.repositories);
        setError(null);
        setLoading(false);
      },
      (err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load repositories.");
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace, fetchAll]);

  const replace = (updated: Repository) =>
    setRepositories((rows) => rows.map((row) => (row.id === updated.id ? updated : row)));

  const refresh = async (repository: Repository) => {
    if (!workspace) return;
    setBusy(repository.id);
    setError(null);
    setNotice(null);
    try {
      const { repository: updated } = await request<{ repository: Repository }>(
        `/api/workspaces/${workspace.slug}/repositories/${repository.id}`,
        { method: "PATCH", body: JSON.stringify({ refresh: true }) }
      );
      replace(updated);
      setNotice(`Refreshed ${updated.name}: default branch ${updated.defaultBranch}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not refresh the repository.");
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (repository: Repository) => {
    if (!workspace) return;
    setBusy(repository.id);
    setError(null);
    setNotice(null);
    try {
      const { repository: updated } = await request<{ repository: Repository }>(
        `/api/workspaces/${workspace.slug}/repositories/${repository.id}/access`,
        { method: "DELETE" }
      );
      replace(updated);
      setNotice(
        updated.public
          ? `Your agents can still clone ${updated.name}, which is public, but no longer push it.`
          : `Your agents no longer reach ${updated.name}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disconnect it.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!workspace || !deleting) return;
    setBusy(deleting.id);
    setError(null);
    setNotice(null);
    try {
      await request<void>(`/api/workspaces/${workspace.slug}/repositories/${deleting.id}`, { method: "DELETE" });
      setNotice(`Deleted the repository ${deleting.name}.`);
      setDeleting(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete it.");
    } finally {
      setBusy(null);
    }
  };

  const withoutAccess = repositories.filter((repository) => !repository.access).length;

  return (
    <WorkspacePage slug="repositories">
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
          Loading repositories…
        </p>
      ) : (
        <div className="space-y-10">
          <SettingsGroup title="Repositories">
            <div className="flex items-start gap-3 py-4">
              <div className="min-w-0 flex-1">
                <p className="font-medium text-sm">Repositories agents work on</p>
                <p className="mt-1 text-muted-foreground text-sm">
                  Agents choose repositories by their descriptions. Each member reaches them with their own git
                  access, from{" "}
                  <Link className="underline underline-offset-2" href={GIT_ACCESS_HREF}>
                    Settings → Git access
                  </Link>
                  : your agents only see the repositories you have access to, and only push the ones you reach
                  with a token or GitHub connection.
                  {admin && " Add any your GitHub connections can see, or any by HTTPS URL. Mark a repository read-only to let agents read it without pushing."}
                </p>
                {credentials.length === 0 && (
                  <p className="mt-2 text-muted-foreground text-xs">
                    You have no git access yet.{" "}
                    <Link className="underline underline-offset-2" href={GIT_ACCESS_HREF}>
                      Connect GitHub or add a token
                    </Link>{" "}
                    to reach private repositories and push.
                  </p>
                )}
              </div>
              {admin && (
                <Button onClick={() => setRepositoryDialog(null)} size="sm">
                  <PlusIcon />Add repository
                </Button>
              )}
            </div>
            {repositories.length === 0 ? (
              <p className="py-5 text-muted-foreground text-sm">
                No repositories yet.{admin ? "" : " A workspace admin adds them."}
              </p>
            ) : (
              repositories.map((repository) => {
                const access = accessLabel(repository);
                return (
                  <div className="flex min-w-0 items-center gap-3 py-4" key={repository.id}>
                    <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-sm">{repository.name}</p>
                      <p className="truncate text-muted-foreground text-xs">
                        {[
                          repository.url,
                          `default branch ${repository.defaultBranch}`,
                          ...(repository.public ? ["public"] : []),
                          ...(repository.readOnly ? ["read-only"] : []),
                          ...(repository.deleteBranchAfterMerge ? ["deletes merged branches"] : []),
                        ].join(" · ")}
                      </p>
                      <p
                        className={
                          access.tone === "none"
                            ? "truncate text-amber-700 text-xs dark:text-amber-400"
                            : "truncate text-muted-foreground text-xs"
                        }
                      >
                        {access.text}
                      </p>
                      {repository.description && (
                        <p className="truncate text-muted-foreground text-xs">{repository.description}</p>
                      )}
                    </div>
                    {repository.access ? (
                      <Button
                        aria-label={`Disconnect your access to ${repository.name}`}
                        disabled={busy === repository.id}
                        onClick={() => void disconnect(repository)}
                        size="icon-sm"
                        title="Disconnect your access"
                        variant="ghost"
                      >
                        <UnlinkIcon />
                      </Button>
                    ) : (
                      <Button
                        disabled={busy === repository.id}
                        onClick={() => setAccessDialog(repository)}
                        size="sm"
                        variant="outline"
                      >
                        <LinkIcon />Connect
                      </Button>
                    )}
                    {repository.access && (
                      <Button
                        aria-label={`Change your access to ${repository.name}`}
                        onClick={() => setAccessDialog(repository)}
                        size="icon-sm"
                        title="Change which of your tokens or connections reaches it"
                        variant="ghost"
                      >
                        <KeyRoundIcon />
                      </Button>
                    )}
                    {admin && (
                      <>
                        <Button
                          aria-label={`Refresh ${repository.name}`}
                          disabled={busy === repository.id || (!repository.access && !repository.public)}
                          onClick={() => void refresh(repository)}
                          size="icon-sm"
                          title="Read the default branch from the host again, with your access"
                          variant="ghost"
                        >
                          {busy === repository.id ? <Spinner /> : <RefreshCwIcon />}
                        </Button>
                        <Button
                          aria-label={`Edit ${repository.name}`}
                          onClick={() => setRepositoryDialog(repository)}
                          size="icon-sm"
                          variant="ghost"
                        >
                          <PencilIcon />
                        </Button>
                        <Button
                          aria-label={`Delete ${repository.name}`}
                          onClick={() => setDeleting(repository)}
                          size="icon-sm"
                          variant="ghost"
                        >
                          <Trash2Icon />
                        </Button>
                      </>
                    )}
                  </div>
                );
              })
            )}
            {withoutAccess > 0 && credentials.length > 0 && (
              <p className="py-4 text-muted-foreground text-xs">
                Connect tries your tokens and GitHub connections for the repository&apos;s host until one can read
                it. Grant one access on the host first if none can.
              </p>
            )}
          </SettingsGroup>

          {workspace && <AutoMergeSetting admin={admin} key={`auto-merge-${workspace.id}`} workspace={workspace} />}
        </div>
      )}

      <Dialog onOpenChange={(open) => !open && setAccessDialog(null)} open={accessDialog !== null}>
        {accessDialog && workspace && (
          <AccessForm
            credentials={credentials}
            onSaved={(updated) => {
              setAccessDialog(null);
              replace(updated);
              setNotice(
                updated.access
                  ? `Your agents reach ${updated.name} with ${updated.access.credentialName}.`
                  : `Saved your access to ${updated.name}.`
              );
            }}
            repository={accessDialog}
            workspaceSlug={workspace.slug}
          />
        )}
      </Dialog>

      <Dialog
        onOpenChange={(open) => !open && setRepositoryDialog(undefined)}
        open={repositoryDialog !== undefined}
      >
        {repositoryDialog !== undefined && workspace && (
          <RepositoryForm
            credentials={credentials}
            onSaved={async (message) => {
              setRepositoryDialog(undefined);
              setNotice(message);
              await load();
            }}
            repositories={repositories}
            repository={repositoryDialog}
            workspaceSlug={workspace.slug}
          />
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setDeleting(null)} open={deleting !== null}>
        {deleting && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete {deleting.name}?</DialogTitle>
              <DialogDescription>
                Its branches on the host stay there. No session&apos;s next run clones it again, and everyone&apos;s
                access to it goes with it.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button disabled={busy !== null} onClick={() => void remove()} variant="destructive">
                {busy && <Spinner />}
                Delete
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </WorkspacePage>
  );
}

/**
 * Connect the caller's own access to a repository: one of their tokens or
 * GitHub connections for its host, checked against the host before it is
 * saved. "Try each" lets the server pick the first that can read it.
 */
function AccessForm({
  workspaceSlug,
  repository,
  credentials,
  onSaved,
}: {
  workspaceSlug: string;
  repository: Repository;
  credentials: GitCredential[];
  onSaved: (repository: Repository) => void;
}) {
  const host = hostOf(repository.url);
  const candidates = credentials.filter((credential) => credential.host === host);
  const [credentialId, setCredentialId] = useState(repository.access?.credentialId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const { repository: updated } = await request<{ repository: Repository }>(
        `/api/workspaces/${workspaceSlug}/repositories/${repository.id}/access`,
        { method: "PUT", body: JSON.stringify(credentialId ? { credentialId } : {}) }
      );
      onSaved(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect it.");
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Your access to {repository.name}</DialogTitle>
        <DialogDescription>
          {repository.readOnly
            ? `Your agents clone ${repository.name} with one of your own tokens or GitHub connections for ${host}, but can't push it: it is read-only in this workspace.`
            : `Your agents clone and push ${repository.name} with one of your own tokens or GitHub connections for ${host}.`}{" "}
          ApexBuild checks it can read the repository first.
        </DialogDescription>
      </DialogHeader>
      {candidates.length === 0 ? (
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            You have no token or GitHub connection for {host}.{" "}
            {repository.public && "Your agents can clone this public repository, but not push it. "}
          </p>
          <Link className="inline-flex items-center gap-1.5 text-primary hover:underline" href={GIT_ACCESS_HREF}>
            <PlugIcon className="size-4" />
            Connect GitHub or add a token in Settings → Git access
          </Link>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>Close</DialogClose>
          </DialogFooter>
        </div>
      ) : (
        <form className="space-y-3" onSubmit={submit}>
          <label className="block space-y-1 text-sm">
            <span className="font-medium">Reach it with</span>
            <select
              className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
              onChange={(event) => setCredentialId(event.target.value)}
              value={credentialId}
            >
              <option value="">Try each of mine for {host}</option>
              {candidates.map((credential) => (
                <option key={credential.id} value={credential.id}>
                  {credential.name} ({credential.kind === "github-app" ? "GitHub App" : credential.host})
                </option>
              ))}
            </select>
          </label>
          {error && <p className="text-destructive text-sm" role="alert">{error}</p>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button disabled={saving} type="submit">
              {saving && <Spinner />}{saving ? "Checking…" : "Connect"}
            </Button>
          </DialogFooter>
        </form>
      )}
    </DialogContent>
  );
}

/**
 * Automatic merge: merge a session's finished work into the default branch
 * without a pull request when GitHub allows it, and whether GitHub Actions has
 * to pass first. The workspace's settings, for admins to change; each session's
 * merge is done with its person's own git access.
 */
function AutoMergeSetting({ workspace, admin }: { workspace: Workspace; admin: boolean }) {
  return (
    <SettingsGroup title="Automatic merge">
      <WorkspaceSwitch
        admin={admin}
        checked={workspace.autoMerge}
        label="Merge finished work into the default branch"
        patch={(autoMerge) => ({ autoMerge })}
      >
        <span className="block text-muted-foreground text-sm">
          When a session&apos;s run finishes, ApexBuild merges its pushed branches into each
          repository&apos;s default branch on github.com, without opening a pull request. Merge
          conflicts start a subagent that resolves them, like a pull request&apos;s. A pull request
          is opened only when GitHub won&apos;t update the branch directly (branch protection,
          checks or reviews). Each session&apos;s work is merged with its person&apos;s own git access,
          so their token or GitHub connection needs to be allowed to push there.
        </span>
        <span className="mt-1 block text-muted-foreground text-sm">
          Subagents&apos; branches are always merged into their manager&apos;s session branch when
          they finish, whether this is on or off. This setting only decides whether the
          session&apos;s branch then goes on to the default branch by itself; when it&apos;s off,
          that happens only when you merge it.
        </span>
      </WorkspaceSwitch>
      <WorkspaceSwitch
        admin={admin}
        checked={workspace.waitForCi}
        label="Wait for GitHub Actions before merging"
        patch={(waitForCi) => ({ waitForCi })}
      >
        <span className="block text-muted-foreground text-sm">
          ApexBuild watches the workflows that run on what a session pushed, and merges it
          automatically only once they pass. When one fails, nothing is merged: the session&apos;s
          manager gets a message with the error, fixes it and pushes again. If your workflows run on
          pull requests, automatic merge opens one so that they start.
        </span>
        <span className="mt-1 block text-muted-foreground text-sm">
          With automatic merge off, the manager still hears about failures, and the session shows
          how the workflows went. The Merge button never waits. Each person&apos;s token or GitHub
          connection needs to be allowed to read Actions.
        </span>
      </WorkspaceSwitch>
    </SettingsGroup>
  );
}

/** One on/off setting of the workspace, saved when it is clicked. */
function WorkspaceSwitch({
  label,
  checked,
  admin,
  patch,
  children,
}: {
  label: string;
  checked: boolean;
  admin: boolean;
  /** The change that turns it on or off. */
  patch: (checked: boolean) => WorkspacePatch;
  children: ReactNode;
}) {
  const { updateWorkspace } = useWorkspaces();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = async (next: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await updateWorkspace(patch(next));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the setting.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <label className={admin ? "flex cursor-pointer gap-3 py-4 hover:bg-muted/50" : "flex gap-3 py-4"}>
      <input
        checked={checked}
        className="mt-0.5 size-4 shrink-0 accent-primary"
        disabled={saving || !admin}
        onChange={(event) => void toggle(event.currentTarget.checked)}
        type="checkbox"
      />
      <span className="min-w-0">
        <span className="flex items-center gap-2 font-medium text-sm">
          {label}
          {saving && <Spinner />}
        </span>
        {children}
        {!admin && (
          <span className="mt-1 block text-muted-foreground text-sm">Only workspace admins change this.</span>
        )}
        {error && (
          <span className="mt-1 block text-destructive text-sm" role="alert">
            {error}
          </span>
        )}
      </span>
    </label>
  );
}

type HostListing =
  | { status: "loading" }
  | { status: "ready"; repositories: HostRepository[]; truncated: boolean }
  | { status: "error"; error: string };

/** Compare repository URLs the way the host does: no case, no `.git`, no trailing slash. */
const sameRepository = (url: string) => url.trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");

/** Each of the user's listable tokens' and connections' repositories, fetched once per open dialog. */
function useHostRepositories(credentials: GitCredential[]) {
  const ids = credentials.map((credential) => credential.id).join(",");
  const [listings, setListings] = useState<Record<string, HostListing>>({});

  const fetchListing = useCallback(
    (credentialId: string, signal?: AbortSignal) =>
      request<HostRepositoryList>(
        `/api/account/git-credentials/${credentialId}/repositories`,
        { signal }
      ).then(
        (list) => setListings((prev) => ({ ...prev, [credentialId]: { status: "ready", ...list } })),
        (err) => {
          if (signal?.aborted) return;
          setListings((prev) => ({
            ...prev,
            [credentialId]: {
              status: "error",
              error: err instanceof Error ? err.message : "Could not list the repositories.",
            },
          }));
        }
      ),
    []
  );

  useEffect(() => {
    const controller = new AbortController();
    for (const id of ids.split(",").filter(Boolean)) void fetchListing(id, controller.signal);
    return () => controller.abort();
  }, [ids, fetchListing]);

  const retry = (credentialId: string) => {
    setListings((prev) => ({ ...prev, [credentialId]: { status: "loading" } }));
    void fetchListing(credentialId);
  };

  return { listing: (id: string): HostListing => listings[id] ?? { status: "loading" }, retry };
}

/** Rank a repository for the picker's search: its name first, then owner/name, then the description. */
function matchRepository(_value: string, search: string, keywords?: string[]) {
  const needle = search.trim().toLowerCase();
  if (!needle) return 1;
  const [fullName = "", description = ""] = (keywords ?? []).map((k) => k.toLowerCase());
  if (fullName.split("/").at(-1)?.startsWith(needle)) return 1;
  if (fullName.includes(needle)) return 0.8;
  if (description.includes(needle)) return 0.5;
  return 0;
}

function RepositoryPicker({
  credentials,
  existing,
  listing,
  onPick,
  onRetry,
  onEnterUrl,
}: {
  credentials: GitCredential[];
  existing: Repository[];
  listing: (credentialId: string) => HostListing;
  onPick: (credential: GitCredential, repository: HostRepository) => void;
  onRetry: (credentialId: string) => void;
  onEnterUrl: () => void;
}) {
  const added = useMemo(() => new Set(existing.map((r) => sameRepository(r.url))), [existing]);
  const listings = credentials.map((credential) => ({ credential, listing: listing(credential.id) }));
  const loading = listings.filter(({ listing }) => listing.status === "loading");
  const anyReady = listings.some(({ listing }) => listing.status === "ready");

  return (
    <DialogContent className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Add repository</DialogTitle>
        <DialogDescription>
          Choose one your own GitHub {credentials.length === 1 ? "connection" : "connections"} can see, or enter
          any HTTPS URL.
        </DialogDescription>
      </DialogHeader>
      <Command className="rounded-lg! border bg-transparent p-0" filter={matchRepository} label="Repositories">
        <CommandInput autoFocus placeholder="Search repositories" />
        <CommandList className="max-h-80">
          {anyReady && <CommandEmpty>No repository matches.</CommandEmpty>}
          {!anyReady && loading.length > 0 && (
            <p className="flex items-center justify-center gap-2 py-6 text-muted-foreground text-sm">
              <Spinner />Listing repositories…
            </p>
          )}
          {listings.map(({ credential, listing }) =>
            listing.status !== "ready" ? null : (
              <CommandGroup heading={credentials.length > 1 ? credential.name : undefined} key={credential.id}>
                {listing.repositories.map((repo) => {
                  const isAdded = added.has(sameRepository(repo.url));
                  const tag = isAdded ? "Added" : repo.archived ? "Archived" : repo.readOnly ? "Read-only" : null;
                  return (
                    <CommandItem
                      disabled={isAdded}
                      key={repo.fullName}
                      keywords={[repo.fullName, repo.description]}
                      onSelect={() => onPick(credential, repo)}
                      value={`${credential.id}:${repo.fullName}`}
                    >
                      {repo.private ? (
                        <LockIcon aria-label="Private" className="text-muted-foreground" />
                      ) : (
                        <GlobeIcon aria-label="Public" className="text-muted-foreground" />
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="truncate">{repo.fullName}</p>
                        {repo.description && (
                          <p className="truncate text-muted-foreground text-xs">{repo.description}</p>
                        )}
                      </div>
                      {tag && <span className="shrink-0 text-muted-foreground text-xs">{tag}</span>}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )
          )}
        </CommandList>
      </Command>
      {listings.some(({ listing }) => listing.status !== "ready" || listing.truncated || !listing.repositories.length) && (
        <div className="space-y-1.5 text-xs">
          {listings.map(({ credential, listing }) => {
            if (listing.status === "loading") {
              return anyReady ? (
                <p className="flex items-center gap-2 text-muted-foreground" key={credential.id}>
                  <Spinner />Listing {credential.name}…
                </p>
              ) : null;
            }
            if (listing.status === "error") {
              return (
                <div className="flex items-center gap-2" key={credential.id}>
                  <p className="min-w-0 flex-1 text-destructive" role="alert">
                    {credential.name}: {listing.error}
                  </p>
                  <Button onClick={() => onRetry(credential.id)} size="xs" variant="outline">
                    Try again
                  </Button>
                </div>
              );
            }
            if (!listing.repositories.length) {
              return (
                <p className="text-muted-foreground" key={credential.id}>
                  {credential.name} can&apos;t see any repositories. Grant it some on GitHub.
                </p>
              );
            }
            if (listing.truncated) {
              return (
                <p className="text-muted-foreground" key={credential.id}>
                  {credential.name}: showing the {listing.repositories.length.toLocaleString()} most recently
                  pushed. Add others by URL.
                </p>
              );
            }
            return null;
          })}
        </div>
      )}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
        <Button onClick={onEnterUrl} type="button" variant="outline">
          Enter a URL
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

function RepositoryForm({
  workspaceSlug,
  repository,
  repositories,
  credentials,
  onSaved,
}: {
  workspaceSlug: string;
  repository: Repository | null;
  /** The workspace's repositories, to mark the ones already added. */
  repositories: Repository[];
  /** The caller's own tokens and GitHub connections: a new repository is checked, and reached, with one. */
  credentials: GitCredential[];
  onSaved: (message: string) => Promise<void>;
}) {
  // Only a new repository is picked; tokens that can't be read can't list either.
  const [listable] = useState(() =>
    repository ? [] : credentials.filter((credential) => credential.canListRepositories && credential.readable)
  );
  const hosts = useHostRepositories(listable);
  const [step, setStep] = useState<"pick" | "details">(listable.length ? "pick" : "details");
  const [prefilled, setPrefilled] = useState("");
  const [url, setUrl] = useState(repository?.url ?? "");
  const [name, setName] = useState(repository?.name ?? "");
  const [description, setDescription] = useState(repository?.description ?? "");
  const [defaultBranch, setDefaultBranch] = useState(repository?.defaultBranch ?? "");
  const [deleteBranchAfterMerge, setDeleteBranchAfterMerge] = useState(
    repository?.deleteBranchAfterMerge ?? false
  );
  const [readOnly, setReadOnly] = useState(repository?.readOnly ?? false);
  // "auto": the server picks the best of the caller's for the URL; "": none, a public repository.
  const [credentialId, setCredentialId] = useState(credentials.length ? "auto" : "");
  const urlHost = hostOf(url.trim());
  const forHost = credentials.filter((credential) => !urlHost || credential.host === urlHost);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = (credential: GitCredential, repo: HostRepository) => {
    setUrl(repo.url);
    setCredentialId(credential.id);
    // Take GitHub's description unless the user wrote their own.
    if (!description.trim() || description === prefilled) {
      setDescription(repo.description);
      setPrefilled(repo.description);
    }
    setError(null);
    setStep("details");
  };

  if (step === "pick") {
    return (
      <RepositoryPicker
        credentials={listable}
        existing={repositories}
        listing={hosts.listing}
        onEnterUrl={() => {
          setError(null);
          setStep("details");
        }}
        onPick={pick}
        onRetry={hosts.retry}
      />
    );
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    const branch = defaultBranch.trim();
    try {
      if (repository) {
        await request(`/api/workspaces/${workspaceSlug}/repositories/${repository.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            name,
            description,
            deleteBranchAfterMerge,
            readOnly,
            ...(branch !== repository.defaultBranch && { defaultBranch: branch }),
          }),
        });
        await onSaved(`Saved the repository ${name || repository.name}.`);
      } else {
        await request(`/api/workspaces/${workspaceSlug}/repositories`, {
          method: "POST",
          body: JSON.stringify({
            url,
            ...(name.trim() && { name }),
            description,
            // Empty: the branch the host names.
            ...(branch && { defaultBranch: branch }),
            // Left out: the best of the caller's own; null: a public repository.
            ...(credentialId !== "auto" && { credentialId: credentialId || null }),
            deleteBranchAfterMerge,
            readOnly,
          }),
        });
        await onSaved(`Added the repository ${name || url}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the repository.");
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{repository ? "Edit repository" : "Add repository"}</DialogTitle>
        <DialogDescription>
          {repository
            ? "Agents see the name and description. Sessions start their branch from the default branch."
            : "ApexBuild checks the URL and token before saving it."}
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={submit}>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">HTTPS URL</span>
          <Input
            disabled={!!repository}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://github.com/acme/web"
            required
            value={url}
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Name</span>
          <Input
            maxLength={63}
            onChange={(event) => setName(event.target.value.toLowerCase())}
            placeholder={repository ? "" : "Automatic from the URL"}
            value={name}
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Description</span>
          <Textarea
            className="min-h-20"
            maxLength={1_000}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What the repository holds. Agents choose by this."
            value={description}
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Default branch</span>
          <Input
            maxLength={MAX_BRANCH_NAME_CHARS}
            onChange={(event) => setDefaultBranch(event.target.value)}
            placeholder="main"
            required={!!repository}
            value={defaultBranch}
          />
          <span className="text-muted-foreground text-xs">
            {repository
              ? "Sessions start their branch from this one. Refresh reads the branch the host names instead."
              : "Empty: the branch the host names. Set it for a host that doesn't say, or for another branch."}
          </span>
        </label>
        {!repository && (
          <label className="block space-y-1 text-sm">
            <span className="font-medium">Your access</span>
            <select
              className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
              onChange={(event) => setCredentialId(event.target.value)}
              value={credentialId}
            >
              {credentials.length > 0 && <option value="auto">One of mine for its host</option>}
              {forHost.map((credential) => (
                <option key={credential.id} value={credential.id}>
                  {credential.name} ({credential.kind === "github-app" ? "GitHub App" : credential.host})
                </option>
              ))}
              <option value="">None: a public repository, read-only</option>
            </select>
            <span className="text-muted-foreground text-xs">
              Checked with one of your own tokens or GitHub connections, which becomes your access to it.
              Other members connect theirs; it is connected for them when one of theirs can read it.
            </span>
          </label>
        )}
        <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm hover:bg-muted/50">
          <input
            checked={readOnly}
            className="mt-0.5 size-4 shrink-0 accent-primary"
            onChange={(event) => setReadOnly(event.currentTarget.checked)}
            type="checkbox"
          />
          <span className="min-w-0">
            <span className="block font-medium">Read-only</span>
            <span className="mt-0.5 block text-muted-foreground text-xs">
              Agents can clone {name.trim() || url.trim() || "this repository"} and read it, but never push to it.
              ApexBuild won&apos;t open or merge pull requests, auto-merge branches, or delete its branches.
            </span>
          </span>
        </label>
        <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm hover:bg-muted/50">
          <input
            checked={deleteBranchAfterMerge}
            className="mt-0.5 size-4 shrink-0 accent-primary"
            onChange={(event) => setDeleteBranchAfterMerge(event.currentTarget.checked)}
            type="checkbox"
          />
          <span className="min-w-0">
            <span className="block font-medium">Delete the branch after merge</span>
            <span className="mt-0.5 block text-muted-foreground text-xs">
              When a session&apos;s branch is merged into {defaultBranch.trim() || "the default branch"},
              or a subagent&apos;s into its manager&apos;s branch, ApexBuild deletes it on github.com
              through the API. The commits stay in the branch they were merged into, and a branch
              that got new commits after the merge is left alone.
            </span>
          </span>
        </label>
        {error && <p className="text-destructive text-sm" role="alert">{error}</p>}
        <DialogFooter>
          {listable.length > 0 && (
            <Button
              className="sm:mr-auto"
              disabled={saving}
              onClick={() => setStep("pick")}
              type="button"
              variant="ghost"
            >
              Back
            </Button>
          )}
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button
            disabled={saving || !url.trim() || (!!repository && !defaultBranch.trim())}
            type="submit"
          >
            {saving && <Spinner />}{saving ? "Checking…" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
