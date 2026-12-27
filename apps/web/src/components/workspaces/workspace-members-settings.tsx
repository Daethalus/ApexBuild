import { SearchIcon, Trash2Icon, UserPlusIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import {
  SettingsGroup,
  SettingsPageHeader,
} from "@/components/settings/settings-page";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import {
  type AddWorkspaceMemberResponse,
  WORKSPACE_ROLES,
  type WorkspaceMember,
  type WorkspaceMembersResponse,
  type WorkspaceRole,
  type WorkspaceUser,
  type WorkspaceUsersResponse,
} from "@/lib/workspaces/types";

import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaces } from "./workspaces-provider";

const roleLabel: Record<WorkspaceRole, string> = {
  admin: "Admin",
  member: "Member",
};

const roleItems = WORKSPACE_ROLES.map((role) => ({ value: role, label: roleLabel[role] }));

const initials = (person: { name: string; email: string }) => {
  const source = person.name.trim() || person.email.split("@")[0] || "?";
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : source.slice(0, 2)).toUpperCase();
};

/** Members in the same order the API lists them: admins first, then by name. */
const sortMembers = (list: WorkspaceMember[]) =>
  [...list].sort(
    (a, b) =>
      a.role.localeCompare(b.role) ||
      (a.name || a.email).toLowerCase().localeCompare((b.name || b.email).toLowerCase()) ||
      a.email.localeCompare(b.email)
  );

/**
 * Settings → Members. Admins see who can open the workspace, can search the
 * server's accounts to add people, change roles and remove members.
 */
export function WorkspaceMembersSettings() {
  const { workspace } = useWorkspaces();
  const { user } = useCurrentUser();
  const [members, setMembers] = useState<WorkspaceMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [addRole, setAddRole] = useState<WorkspaceRole>("member");
  const [search, setSearch] = useState("");
  // The accounts the last finished search returned, keyed by the query they
  // answer: a newer query shows a spinner until its own results arrive.
  const [searchState, setSearchState] = useState<{
    query: string;
    users: WorkspaceUser[] | null;
    error: string | null;
  }>({ query: "", users: null, error: null });
  const [adding, setAdding] = useState<string | null>(null);
  const [removing, setRemoving] = useState<WorkspaceMember | null>(null);

  const load = useCallback(async () => {
    if (!workspace) return;
    setError(null);
    try {
      const memberList = await request<WorkspaceMembersResponse>(
        `/api/workspaces/${workspace.slug}/members`
      );
      setMembers(memberList.members);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the members.");
    }
  }, [workspace]);

  useEffect(() => {
    if (!workspace) return;
    let cancelled = false;
    request<WorkspaceMembersResponse>(`/api/workspaces/${workspace.slug}/members`).then(
      (memberList) => {
        if (!cancelled) setMembers(memberList.members);
      },
      (err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load the members.");
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  const slug = workspace?.slug;
  const query = search.trim();
  useEffect(() => {
    if (!slug || !query) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      request<WorkspaceUsersResponse>(
        `/api/workspaces/${slug}/users?query=${encodeURIComponent(query)}`
      ).then(
        (data) => {
          if (!cancelled) setSearchState({ query, users: data.users, error: null });
        },
        (err) => {
          if (!cancelled) {
            setSearchState({
              query,
              users: null,
              error: err instanceof Error ? err.message : "Could not search for accounts.",
            });
          }
        }
      );
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [slug, query]);

  const searchPending = query !== searchState.query;
  const results = searchPending ? null : searchState.users;
  const searchError = searchPending ? null : searchState.error;

  const adminCount = members?.filter((member) => member.role === "admin").length ?? 0;
  const loading = !members;

  const changeRole = async (member: WorkspaceMember, role: WorkspaceRole) => {
    if (!workspace || member.role === role || busyMember) return;
    setBusyMember(member.userId);
    setActionError(null);
    setNotice(null);
    try {
      const { member: updated } = await request<{ member: WorkspaceMember }>(
        `/api/workspaces/${workspace.slug}/members/${member.userId}`,
        { method: "PATCH", body: JSON.stringify({ role }) }
      );
      setMembers((current) =>
        current ? sortMembers(current.map((item) => (item.userId === updated.userId ? updated : item))) : null
      );
      if (updated.userId === user.id && updated.role !== "admin") {
        // They can no longer open workspace settings: account settings are
        // the same in every workspace, so they name none.
        window.location.assign(new URL("/settings/account", window.location.origin).toString());
        return;
      }
      setNotice(
        `${updated.name || updated.email} is now ${roleLabel[updated.role].toLowerCase()}.`
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not change the role.");
    } finally {
      setBusyMember(null);
    }
  };

  const addMember = async (account: WorkspaceUser) => {
    if (!workspace || adding) return;
    setAdding(account.id);
    setActionError(null);
    setNotice(null);
    try {
      const { member } = await request<AddWorkspaceMemberResponse>(
        `/api/workspaces/${workspace.slug}/members`,
        { method: "POST", body: JSON.stringify({ userId: account.id, role: addRole }) }
      );
      setMembers((current) =>
        current ? sortMembers([...current.filter((item) => item.userId !== member.userId), member]) : current
      );
      setSearchState((current) => ({
        ...current,
        users: current.users?.filter((item) => item.id !== member.userId) ?? null,
      }));
      setNotice(
        `${member.name || member.email} was added to the workspace as ${roleLabel[member.role].toLowerCase()}.`
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not add the member.");
    } finally {
      setAdding(null);
    }
  };

  const remove = async () => {
    if (!workspace || !removing) return;
    setBusyMember(removing.userId);
    setActionError(null);
    setNotice(null);
    try {
      await request<void>(
        `/api/workspaces/${workspace.slug}/members/${removing.userId}`,
        { method: "DELETE" }
      );
      const removedSelf = removing.userId === user.id;
      setRemoving(null);
      if (removedSelf) {
        // That workspace is no longer open to this account: `/` is the
        // account dashboard, which renders even with no workspaces left.
        const destination = new URL("/", window.location.origin).toString();
        window.location.assign(destination);
        return;
      }
      setMembers((current) =>
        current?.filter((item) => item.userId !== removing.userId) ?? null
      );
      setNotice(`${removing.name || removing.email} was removed from the workspace.`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not remove the member.");
    } finally {
      setBusyMember(null);
    }
  };

  return (
    <>
      <SettingsPageHeader slug="members" />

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
      {actionError && (
        <p className="mb-6 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm" role="alert">
          {actionError}
        </p>
      )}
      {notice && (
        <p aria-live="polite" className="mb-6 rounded-lg border bg-muted/40 p-3 text-sm">
          {notice}
        </p>
      )}

      {loading ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading members…
        </p>
      ) : (
        <div className="space-y-10">
          <div className="rounded-xl border bg-card p-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2 font-medium text-sm">
                  <UserPlusIcon className="size-4" />
                  Add people
                </p>
                <p className="mt-1 text-muted-foreground text-sm">
                  Search for someone with an account on this server and add them to{" "}
                  {workspace?.name}.
                </p>
              </div>
              <Select
                items={roleItems}
                onValueChange={(value) => {
                  if (typeof value === "string") setAddRole(value as WorkspaceRole);
                }}
                value={addRole}
              >
                <SelectTrigger aria-label="Role for new members" className="w-32" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WORKSPACE_ROLES.map((role) => (
                    <SelectItem key={role} value={role}>
                      {roleLabel[role]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="relative mt-3">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search accounts by name or email"
                className="pl-8"
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by name or email"
                type="search"
                value={search}
              />
            </div>

            {query && (
              <div aria-live="polite" className="mt-2 overflow-hidden rounded-lg border bg-background/60">
                {searchPending ? (
                  <p className="flex items-center gap-2 px-3 py-3 text-muted-foreground text-sm">
                    <Spinner />
                    Searching accounts…
                  </p>
                ) : searchError ? (
                  <p className="px-3 py-3 text-destructive text-sm" role="alert">
                    {searchError}
                  </p>
                ) : !results?.length ? (
                  <p className="px-3 py-3 text-muted-foreground text-sm">
                    No accounts outside this workspace match “{query}”.
                  </p>
                ) : (
                  <ul className="divide-y">
                    {results.map((account) => {
                      const busy = adding === account.id;
                      return (
                        <li className="flex min-w-0 items-center gap-3 px-3 py-2.5" key={account.id}>
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-xs">
                            {initials(account)}
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium text-sm">
                              {account.name || account.email}
                            </p>
                            <p className="truncate text-muted-foreground text-xs">{account.email}</p>
                          </div>
                          <Button
                            aria-label={`Add ${account.name || account.email} as ${roleLabel[addRole].toLowerCase()}`}
                            disabled={adding !== null}
                            onClick={() => void addMember(account)}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            {busy ? <Spinner /> : <UserPlusIcon />}
                            Add
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>

          <SettingsGroup title={`Members (${members?.length ?? 0})`}>
            {members?.map((member) => {
              const self = member.userId === user.id;
              const lastAdmin = member.role === "admin" && adminCount <= 1;
              const busy = busyMember === member.userId;
              return (
                <div className="flex min-w-0 items-center gap-3 py-4" key={member.userId}>
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-xs">
                    {initials(member)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <p className="truncate font-medium text-sm">
                        {member.name || member.email}
                      </p>
                      {self && <Badge variant="secondary">You</Badge>}
                      {member.role === "admin" && <Badge variant="outline">Admin</Badge>}
                    </div>
                    <p className="truncate text-muted-foreground text-xs">
                      {member.email}
                      {lastAdmin && " · the workspace needs one admin"}
                    </p>
                  </div>
                  <Select
                    items={roleItems}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        void changeRole(member, value as WorkspaceRole);
                      }
                    }}
                    value={member.role}
                  >
                    <SelectTrigger
                      aria-label={`Role of ${member.name || member.email}`}
                      disabled={busy || lastAdmin}
                      size="sm"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {WORKSPACE_ROLES.map((role) => (
                        <SelectItem key={role} value={role}>
                          {roleLabel[role]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    aria-label={`Remove ${member.name || member.email}`}
                    disabled={busy || lastAdmin}
                    onClick={() => setRemoving(member)}
                    size="icon-sm"
                    variant="ghost"
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              );
            })}
          </SettingsGroup>
        </div>
      )}

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setRemoving(null);
            setActionError(null);
          }
        }}
        open={removing !== null}
      >
        {removing && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                Remove {removing.name || removing.email}?
              </DialogTitle>
              <DialogDescription>
                They lose access to this workspace and its sessions, tasks and agents. Their
                existing sessions and tasks stay in the workspace.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button
                disabled={busyMember === removing.userId}
                onClick={() => void remove()}
                variant="destructive"
              >
                {busyMember === removing.userId && <Spinner />}
                Remove member
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
