// What pages need before they can show: ApexAgent's server components read it
// from the database, these ask the API (docs/architecture.md §5.4).
import { ApiError, request } from "@/lib/api-client";
import type { AppMode } from "@/lib/app-mode";
import type { AuthMeResponse, AuthUser, OAuthProvider, RegistrationInvitePreview } from "@/lib/auth/types";
import { notFound, redirect } from "@/lib/navigation";
import { workspaceApi } from "@/lib/workspaces/links";
import { isWorkspaceAdmin, type WorkspaceRole } from "@/lib/workspaces/types";
import type { OverviewResponse, PlatformOverview } from "@apex/protocol/director";
import type {
  DashboardKnowledgeResponse,
  KnowledgeArticle,
} from "@apex/protocol/knowledge";

/** `GET /api/auth/options?next=`: what the sign-in screens offer. */
export type AuthOptions = {
  mode: AppMode;
  canRegister: boolean;
  providers: OAuthProvider[];
  /** This is another device than the one the desktop app runs on, and may be paired with it. */
  pairing?: true;
};

/** `GET /api/workspaces/:workspace/access`. */
export type WorkspaceAccess = { workspaceId: string; role: WorkspaceRole };

/** `GET /api/oauth/authorize?<query>`: a valid sign-in request of an MCP client. */
export type AuthorizationRequest = {
  appName: string;
  params: Record<string, string>;
  target: { kind: "site" | "computer" | "app"; label: string };
};

/** Requests in flight. The loaders of nested routes run together and often ask the same. */
const pending = new Map<string, Promise<unknown>>();

function get<T>(url: string): Promise<T> {
  const running = pending.get(url);
  if (running) return running as Promise<T>;
  const started = request<T>(url).finally(() => pending.delete(url));
  pending.set(url, started);
  return started;
}

const status = (error: unknown) => (error instanceof ApiError ? error.status : null);

/** The signed-in user, or null. */
export async function currentUser(): Promise<AuthUser | null> {
  try {
    return (await get<AuthMeResponse>("/api/auth/me")).user;
  } catch (error) {
    if (status(error) === 401) return null;
    throw error;
  }
}

/** The signed-in user, or a redirect to `/login`. */
export async function requireUser(): Promise<AuthUser> {
  return (await currentUser()) ?? redirect("/login");
}

/** Read something only signed-in users get; signed out, go to `/login`. */
async function getSignedIn<T>(url: string): Promise<T> {
  try {
    return await get<T>(url);
  } catch (error) {
    if (status(error) === 401) redirect("/login");
    if (status(error) === 404) notFound();
    throw error;
  }
}

export const authOptions = (next: string | null): Promise<AuthOptions> =>
  get(`/api/auth/options${next ? `?next=${encodeURIComponent(next)}` : ""}`);

export const overview = async (): Promise<PlatformOverview> =>
  (await getSignedIn<OverviewResponse>("/api/overview")).overview;

export const dashboardKnowledge = (): Promise<DashboardKnowledgeResponse> =>
  getSignedIn("/api/knowledge");

export const builtinArticle = async (slug: string): Promise<KnowledgeArticle> =>
  (await getSignedIn<{ article: KnowledgeArticle }>(`/api/knowledge/${encodeURIComponent(slug)}`))
    .article;

export const invitePreview = async (token: string): Promise<RegistrationInvitePreview | null> =>
  (
    await get<{ preview: RegistrationInvitePreview | null }>(
      `/api/registration/invites/preview?token=${encodeURIComponent(token)}`
    )
  ).preview;

/**
 * The signed-in user's access to the workspace a page URL names (its slug or
 * id). Not a member and no such workspace are the same: the not-found page.
 */
export const workspaceAccess = (workspace: string): Promise<WorkspaceAccess> =>
  getSignedIn(workspaceApi(workspace, "/access"));

/** For pages of the workspace's admins: members go to `destination`. */
export async function requireWorkspaceAdmin(workspace: string, destination: string): Promise<null> {
  const { role } = await workspaceAccess(workspace);
  if (!isWorkspaceAdmin(role)) redirect(destination);
  return null;
}

/** An MCP client's sign-in request, or why the server refuses it. */
export async function authorizationRequest(
  search: string
): Promise<AuthorizationRequest | { error: string }> {
  try {
    return await get<AuthorizationRequest>(`/api/oauth/authorize${search}`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 400) return { error: error.message };
    throw error;
  }
}
