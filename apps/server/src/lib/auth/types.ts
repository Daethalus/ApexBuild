export const OAUTH_PROVIDERS = ["github", "google"] as const;

export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export function isOAuthProvider(value: string): value is OAuthProvider {
  return (OAUTH_PROVIDERS as readonly string[]).includes(value);
}

/** The signed-in user, as the browser may see it. Never includes credentials. */
export type AuthUser = {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  /** False for an OAuth-only account; the account page can then set one. */
  hasPassword: boolean;
  /** Linked sign-in providers. */
  providers: OAuthProvider[];
  /** Manages what belongs to the whole server, like its GitHub App and who may sign up. */
  serverAdmin: boolean;
  /** False until they finish the welcome setup: signing in leads there (`homePath`). */
  setupDone: boolean;
  /** Signed in on a device paired with the desktop app (docs/architecture.md §5.9), which may do less than the computer. */
  viaDevice?: true;
};

/** Where signing in leads when it wasn't asked from a page: the welcome setup until it is done, then the dashboard. */
export const homePath = (user: AuthUser) => (user.setupDone ? "/" : "/onboarding");

export type AuthMeResponse = { user: AuthUser };

/** `POST /api/auth/pair`: the code shown on the computer. */
export type PairRequest = { code: string };
export type PairResponse = { user: AuthUser };

export type LoginRequest = { email: string; password: string };
export type RegisterRequest = {
  email: string;
  password: string;
  name?: string;
  /** The invite link's token, which lets a new account in when sign-up is closed. */
  invite?: string;
};
export type ChangePasswordRequest = { currentPassword?: string; newPassword: string };

export type LoginResponse = { user: AuthUser; hasWorkspace: boolean };
export type RegisterResponse = { user: AuthUser };
export type ChangePasswordResponse = { user: AuthUser };

/**
 * A server-wide invite link that lets someone create an account while public
 * registration is closed. It joins no workspace: see `settingsSections` and
 * `lib/server/registration-invites-store.ts`.
 */
export type RegistrationInvite = {
  id: string;
  createdAt: string;
  expiresAt: string;
  createdBy: { name: string; email: string } | null;
};

/** What a registration invite link shows its recipient before they sign up. */
export type RegistrationInvitePreview = {
  invitedBy: string;
  expiresAt: string;
};

export type RegistrationInvitesResponse = {
  /** Whether public registration is open (`PATCH /api/registration`). */
  registrationOpen: boolean;
  invites: RegistrationInvite[];
};

export type CreateRegistrationInviteResponse = {
  invite: RegistrationInvite;
  /** Returned once, to copy or send; only its hash is stored. */
  token: string;
};

/**
 * An account on this server, as Settings → Registration lists it for server
 * admins: who they are, when they joined, how many workspaces they can open,
 * and whether they are a server admin.
 */
export type ServerUser = {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  serverAdmin: boolean;
  createdAt: string;
  /** How many workspaces the account can open. */
  workspaceCount: number;
  hasPassword: boolean;
  providers: OAuthProvider[];
};

export type ServerUsersResponse = { users: ServerUser[] };

export type UpdateServerUserRequest = { serverAdmin: boolean };
export type UpdateServerUserResponse = { user: ServerUser };

/** What deleting an account did to the organizations it administered. */
export type DeleteServerUserResponse = {
  /** Workspaces deleted because the account was alone in their organization. */
  deletedWorkspaces: string[];
  /** Organizations that got another member as admin, and who that is. */
  promotedAdmins: { organization: string; user: string }[];
};

/**
 * A local path from a `next` parameter, or null. Used after sign-in and after
 * an invite link sends someone through login/register.
 */
export function safeNextPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (value.length > 2_000 || value.includes("\\") || /[\r\n]/.test(value)) return null;
  return value;
}

/** The invite token in a `next` path that points at an invite link, or null. */
export function inviteTokenFromPath(path: string | null | undefined): string | null {
  const match = path ? /^\/invite\/([^/?#]+)/.exec(path) : null;
  return match ? match[1] : null;
}
