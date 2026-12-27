import {
  SearchIcon,
  ShieldCheckIcon,
  ShieldMinusIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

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
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { request } from "@/lib/api-client";
import type {
  DeleteServerUserResponse,
  ServerUser,
  ServerUsersResponse,
  UpdateServerUserResponse,
} from "@/lib/auth/types";

import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaces } from "../workspaces/workspaces-provider";

const label = (user: ServerUser) => user.name.trim() || user.email;

const initials = (user: ServerUser) => {
  const source = user.name.trim() || user.email.split("@")[0] || "?";
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : source.slice(0, 2)).toUpperCase();
};

const shortDate = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

const quoted = (names: string[]) => names.map((name) => `“${name}”`).join(", ");

/** What the deletion did beyond removing the account. */
function deletedNotice(name: string, summary: DeleteServerUserResponse): string {
  const parts = [`${name}’s account was deleted.`];
  if (summary.deletedWorkspaces.length) {
    parts.push(
      `${summary.deletedWorkspaces.length === 1 ? "The workspace" : "The workspaces"} ${quoted(summary.deletedWorkspaces)} ${summary.deletedWorkspaces.length === 1 ? "was" : "were"} deleted too.`
    );
  }
  for (const promoted of summary.promotedAdmins) {
    parts.push(`${promoted.user} is now admin of the organization “${promoted.organization}”.`);
  }
  return parts.join(" ");
}

/**
 * Server settings → Registration → Users. Every account on the server, with the two
 * things a server admin can do to one: make it a server admin (or take that
 * away) and delete it.
 */
export function ServerUsersSettings() {
  const { user: currentUser } = useCurrentUser();
  const { workspace } = useWorkspaces();
  const [users, setUsers] = useState<ServerUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ServerUser | null>(null);
  const [search, setSearch] = useState("");

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await request<ServerUsersResponse>("/api/users");
      setUsers(data.users);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the accounts.");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    request<ServerUsersResponse>("/api/users").then(
      (data) => {
        if (!cancelled) setUsers(data.users);
      },
      (err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load the accounts.");
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const changeAdmin = async (user: ServerUser, serverAdmin: boolean) => {
    if (busyId) return;
    setBusyId(user.id);
    setActionError(null);
    setNotice(null);
    try {
      const { user: updated } = await request<UpdateServerUserResponse>(
        `/api/users/${user.id}`,
        { method: "PATCH", body: JSON.stringify({ serverAdmin }) }
      );
      setUsers((current) =>
        current?.map((item) => (item.id === updated.id ? updated : item)) ?? null
      );
      if (updated.id === currentUser.id && !updated.serverAdmin) {
        // Server settings just closed for this account.
        const destination = workspace ? `/${workspace.slug}/settings/account` : "/";
        window.location.assign(new URL(destination, window.location.origin).toString());
        return;
      }
      setNotice(
        serverAdmin
          ? `${label(updated)} is now a server admin.`
          : `${label(updated)} is no longer a server admin.`
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not change the server admin role.");
    } finally {
      setBusyId(null);
    }
  };

  const remove = async () => {
    if (!removing || busyId) return;
    const target = removing;
    setBusyId(target.id);
    setActionError(null);
    setNotice(null);
    try {
      const summary = await request<DeleteServerUserResponse>(`/api/users/${target.id}`, {
        method: "DELETE",
      });
      setUsers((current) => current?.filter((item) => item.id !== target.id) ?? null);
      setRemoving(null);
      setNotice(deletedNotice(label(target), summary));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not delete the account.");
    } finally {
      setBusyId(null);
    }
  };

  const adminCount = users?.filter((user) => user.serverAdmin).length ?? 0;
  const term = search.trim().toLowerCase();
  const filtered = (users ?? []).filter(
    (user) =>
      !term ||
      user.name.toLowerCase().includes(term) ||
      user.email.toLowerCase().includes(term)
  );

  return (
    <section>
      <div className="flex flex-col gap-3 pb-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h3 className="font-medium text-sm">Registered users ({users?.length ?? 0})</h3>
          <p className="text-muted-foreground text-sm">
            Everyone with an account on this server. Server admins manage registration and
            the GitHub App.
          </p>
        </div>
        <div className="relative w-full sm:w-64">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Search users"
            className="pl-8"
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search name or email"
            type="search"
            value={search}
          />
        </div>
      </div>

      {error && (
        <div className="mb-4 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
          <Button onClick={() => void load()} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      )}
      {actionError && (
        <p className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm" role="alert">
          {actionError}
        </p>
      )}
      {notice && (
        <p aria-live="polite" className="mb-4 rounded-lg border bg-muted/40 p-3 text-sm">
          {notice}
        </p>
      )}

      {!users ? (
        !error && (
          <p className="flex items-center gap-2 text-muted-foreground text-sm">
            <Spinner />
            Loading accounts…
          </p>
        )
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                <TableHead>User</TableHead>
                <TableHead className="hidden md:table-cell">Joined</TableHead>
                <TableHead className="hidden text-right sm:table-cell">Workspaces</TableHead>
                <TableHead>Server admin</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!filtered.length ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell className="py-10 text-center text-muted-foreground" colSpan={5}>
                    {term ? `No accounts match “${search.trim()}”.` : "No accounts yet."}
                  </TableCell>
                </TableRow>
              ) : (
                filtered.map((user) => {
                  const self = user.id === currentUser.id;
                  const lastAdmin = user.serverAdmin && adminCount <= 1;
                  const busy = busyId === user.id;
                  const deleteHint = self
                    ? "You can’t delete your own account."
                    : lastAdmin
                      ? "A server needs at least one admin."
                      : `Delete ${label(user)}`;
                  const adminHint = lastAdmin ? "A server needs at least one admin." : undefined;
                  return (
                    <TableRow key={user.id}>
                      <TableCell>
                        <div className="flex items-center gap-3">
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-xs">
                            {initials(user)}
                          </span>
                          <div className="min-w-0">
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="truncate font-medium">{label(user)}</span>
                              {self && <Badge variant="secondary">You</Badge>}
                            </div>
                            <p className="truncate text-muted-foreground text-xs">{user.email}</p>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="hidden text-muted-foreground text-xs md:table-cell">
                        {shortDate(user.createdAt)}
                      </TableCell>
                      <TableCell className="hidden text-right tabular-nums sm:table-cell">
                        {user.workspaceCount}
                      </TableCell>
                      <TableCell>
                        {user.serverAdmin ? (
                          <Badge variant="outline">
                            <ShieldCheckIcon />
                            Admin
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground text-xs">No</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            aria-label={
                              user.serverAdmin
                                ? `Remove server admin from ${label(user)}`
                                : `Make ${label(user)} a server admin`
                            }
                            disabled={busyId !== null || lastAdmin}
                            onClick={() => void changeAdmin(user, !user.serverAdmin)}
                            size="sm"
                            title={adminHint}
                            variant="ghost"
                          >
                            {busy ? (
                              <Spinner />
                            ) : user.serverAdmin ? (
                              <ShieldMinusIcon />
                            ) : (
                              <ShieldCheckIcon />
                            )}
                            <span className="hidden lg:inline">
                              {user.serverAdmin ? "Remove admin" : "Make admin"}
                            </span>
                          </Button>
                          <Button
                            aria-label={`Delete ${label(user)}`}
                            disabled={busyId !== null || self || lastAdmin}
                            onClick={() => setRemoving(user)}
                            size="icon-sm"
                            title={deleteHint}
                            variant="ghost"
                          >
                            <Trash2Icon />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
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
              <DialogTitle>Delete {label(removing)}?</DialogTitle>
              <DialogDescription>
                This removes the account and its sign-in sessions, chats and files. An organization
                where they were the only member is deleted with its workspaces, tasks and agents;
                where they were the only admin, another member becomes admin.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button
                disabled={busyId === removing.id}
                onClick={() => void remove()}
                variant="destructive"
              >
                {busyId === removing.id && <Spinner />}
                Delete account
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
