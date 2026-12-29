// GitHub's API for the server's GitHub App: the manifest flow that creates
// it, the JWT it signs, its installations and the tokens git uses, and the
// user authorization that proves which installations a user may connect.
//
// No database and no `@/` imports: tests load this file with plain Node and a
// fake `fetch`. Tokens and keys only ever go to api.github.com.
import { sign } from "node:crypto";

const GITHUB = "https://github.com";
const GITHUB_API = "https://api.github.com";
const TIMEOUT_MS = 20_000;
const MESSAGE_LIMIT = 300;

/** GitHub's limit for an app's name. */
export const APP_NAME_LIMIT = 34;

/** A GitHub account name: letters, digits and single dashes, at most 39 characters. */
const ACCOUNT_NAME = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i;

export type GitHubPermissionLevel = "read" | "write";
export type GitHubPermissions = Record<string, GitHubPermissionLevel>;

/**
 * Everything agents will use, asked for when the app is created: adding a
 * permission later makes the installation's owner approve it again. Each
 * token asks only for the part its operation needs.
 */
export const GITHUB_APP_PERMISSIONS = {
  metadata: "read",
  contents: "write",
  workflows: "write",
  pull_requests: "write",
  issues: "write",
  actions: "write",
  checks: "read",
  statuses: "read",
  administration: "write",
} as const satisfies GitHubPermissions;

export class GitHubAppError extends Error {
  /** The status for the app's own API response. */
  readonly status: number;
  /** `permissions`: a token asked for a permission the installation hasn't granted. */
  readonly reason?: "permissions";

  constructor(message: string, status: number, reason?: "permissions") {
    super(message);
    this.name = "GitHubAppError";
    this.status = status;
    if (reason) this.reason = reason;
  }
}

/** What signs the app's JWT. */
export type GitHubAppKeys = { clientId: string; privateKey: string };

export type Options = {
  /** For tests. */
  fetch?: typeof fetch;
  signal?: AbortSignal;
};

// ---------------------------------------------------------------------------
// The manifest flow

export type GitHubAppManifest = {
  name: string;
  url: string;
  description: string;
  public: boolean;
  redirect_url: string;
  callback_urls: string[];
  setup_url: string;
  setup_on_update: true;
  request_oauth_on_install: false;
  hook_attributes: { url: string; active: false };
  default_permissions: GitHubPermissions;
  default_events: string[];
};

/** "ApexBuild <host>", cut to GitHub's limit. */
export function defaultAppName(origin: string): string {
  let host = "";
  try {
    host = new URL(origin).hostname;
  } catch {
    // Keep the bare name.
  }
  const name = host && host !== "localhost" ? `ApexBuild ${host}` : "ApexBuild";
  return name.slice(0, APP_NAME_LIMIT).trim();
}

/** Where GitHub sends users back to, on the server's origin. */
export function gitHubAppUrls(origin: string) {
  const base = `${origin.replace(/\/+$/, "")}/api/github-app`;
  return {
    created: `${base}/created`,
    authorized: `${base}/authorized`,
    installed: `${base}/installed`,
  };
}

/**
 * The manifest GitHub creates the server's app from. Its webhook is off. The
 * OAuth callback is how a workspace admin proves which installations they may
 * connect; the setup URL brings them back after installing.
 */
export function gitHubAppManifest(input: { origin: string; name: string; public: boolean }): GitHubAppManifest {
  const origin = input.origin.replace(/\/+$/, "");
  const urls = gitHubAppUrls(origin);
  return {
    name: input.name.trim().slice(0, APP_NAME_LIMIT),
    url: origin,
    description: "Lets ApexBuild agents work with your repositories.",
    public: input.public,
    redirect_url: urls.created,
    callback_urls: [urls.authorized],
    setup_url: urls.installed,
    setup_on_update: true,
    request_oauth_on_install: false,
    hook_attributes: { url: origin, active: false },
    default_permissions: { ...GITHUB_APP_PERMISSIONS },
    default_events: [],
  };
}

/** A GitHub organization name, or null for the user's own account. Throws a 400 when it isn't one. */
export function normalizeOrganization(input: string | null | undefined): string | null {
  const value = (input ?? "").trim().replace(/^@/, "");
  if (!value) return null;
  if (!ACCOUNT_NAME.test(value)) {
    throw new GitHubAppError("Enter the organization's name as GitHub shows it, e.g. acme.", 400);
  }
  return value;
}

/** Where the browser posts the manifest: GitHub's "new app" page for a user or an organization. */
export function manifestFormAction(organization: string | null, state: string): string {
  const path = organization
    ? `/organizations/${encodeURIComponent(organization)}/settings/apps/new`
    : "/settings/apps/new";
  const url = new URL(path, GITHUB);
  url.searchParams.set("state", state);
  return url.toString();
}

/** The app as GitHub returns it from the manifest code. */
export type ConvertedGitHubApp = {
  appId: number;
  slug: string;
  name: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string | null;
  privateKey: string;
  owner: { login: string; type: "User" | "Organization" };
};

/**
 * `POST /app-manifests/{code}/conversions`: the new app's id, key and
 * secrets. The code works once, within an hour of GitHub creating the app.
 */
export async function convertManifest(code: string, options: Options = {}): Promise<ConvertedGitHubApp> {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(code)) {
    throw new GitHubAppError("GitHub sent back a code ApexBuild doesn't understand. Connect GitHub again.", 400);
  }
  const response = await call(`/app-manifests/${code}/conversions`, { method: "POST" }, options);
  if (response.status === 404 || response.status === 422) {
    throw new GitHubAppError(
      "GitHub didn't accept the app's code. It works once, for an hour. Connect GitHub again.",
      422
    );
  }
  if (!response.ok) throw await apiError(response);
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const owner = body?.owner as { login?: unknown; type?: unknown } | undefined;
  const ok =
    body &&
    typeof body.id === "number" &&
    typeof body.slug === "string" &&
    typeof body.client_id === "string" &&
    typeof body.client_secret === "string" &&
    typeof body.pem === "string" &&
    typeof owner?.login === "string" &&
    (owner.type === "User" || owner.type === "Organization");
  if (!ok) throw new GitHubAppError("GitHub sent an app ApexBuild doesn't understand.", 502);
  return {
    appId: body.id as number,
    slug: body.slug as string,
    name: typeof body.name === "string" ? body.name : (body.slug as string),
    clientId: body.client_id as string,
    clientSecret: body.client_secret as string,
    webhookSecret: typeof body.webhook_secret === "string" ? body.webhook_secret : null,
    privateKey: body.pem as string,
    owner: { login: owner!.login as string, type: owner!.type as "User" | "Organization" },
  };
}

// ---------------------------------------------------------------------------
// Acting as the app

/**
 * The app's JWT: RS256, issued a minute ago (GitHub's clocks drift), valid for
 * nine minutes (GitHub allows ten), issued by the client id.
 */
export function appJwt(keys: GitHubAppKeys, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: seconds - 60,
    exp: seconds + 540,
    iss: keys.clientId,
  })}`;
  let signature: Buffer;
  try {
    signature = sign("sha256", Buffer.from(unsigned), keys.privateKey);
  } catch {
    throw new GitHubAppError("The GitHub App's private key can't be used. Connect GitHub again.", 422);
  }
  return `${unsigned}.${signature.toString("base64url")}`;
}

export type GitHubInstallation = {
  id: number;
  account: string;
  accountType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  suspended: boolean;
};

/** At most 1,000 installations or repositories are read from a listing. */
const MAX_PAGES = 10;

function toInstallation(item: Record<string, unknown> | null): GitHubInstallation | null {
  const account = item?.account as { login?: unknown; type?: unknown } | undefined;
  if (typeof item?.id !== "number" || typeof account?.login !== "string") return null;
  return {
    id: item.id,
    account: account.login,
    accountType: account.type === "Organization" ? "Organization" : "User",
    repositorySelection: item.repository_selection === "selected" ? "selected" : "all",
    suspended: item.suspended_at != null,
  };
}

/** Every installation of the app, read with its JWT. */
export async function listAppInstallations(
  keys: GitHubAppKeys,
  options: Options = {}
): Promise<GitHubInstallation[]> {
  const installations: GitHubInstallation[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await call(
      `/app/installations?per_page=100&page=${page}`,
      { auth: `Bearer ${appJwt(keys)}` },
      options
    );
    if (!response.ok) throw await apiError(response);
    const body: unknown = await response.json().catch(() => null);
    if (!Array.isArray(body)) throw new GitHubAppError("GitHub sent a response ApexBuild doesn't understand.", 502);
    for (const item of body as Record<string, unknown>[]) {
      const installation = toInstallation(item);
      if (installation) installations.push(installation);
    }
    if (body.length < 100) break;
  }
  return installations;
}

/**
 * One installation of the app, read with its JWT; null when the app isn't
 * installed there (anymore). Another app's installation is a 404 too.
 */
export async function getInstallation(
  keys: GitHubAppKeys,
  installationId: number,
  options: Options = {}
): Promise<GitHubInstallation | null> {
  const response = await call(
    `/app/installations/${installationId}`,
    { auth: `Bearer ${appJwt(keys)}` },
    options
  );
  if (response.status === 404) return null;
  if (!response.ok) throw await apiError(response);
  const installation = toInstallation((await response.json().catch(() => null)) as Record<string, unknown> | null);
  if (!installation) throw new GitHubAppError("GitHub sent a response ApexBuild doesn't understand.", 502);
  return installation;
}

/**
 * The permissions an installation granted the app (`GET /app/installations/{id}`,
 * read with its JWT): what a director's token may carry. Null when the app
 * isn't installed there (anymore).
 */
export async function getInstallationPermissions(
  keys: GitHubAppKeys,
  installationId: number,
  options: Options = {}
): Promise<Record<string, string> | null> {
  const response = await call(
    `/app/installations/${installationId}`,
    { auth: `Bearer ${appJwt(keys)}` },
    options
  );
  if (response.status === 404) return null;
  if (!response.ok) throw await apiError(response);
  const body = (await response.json().catch(() => null)) as { permissions?: unknown } | null;
  const permissions = body?.permissions;
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) {
    throw new GitHubAppError("GitHub sent a response ApexBuild doesn't understand.", 502);
  }
  const out: Record<string, string> = {};
  for (const [name, level] of Object.entries(permissions as Record<string, unknown>)) {
    if (typeof level === "string" && /^[a-z_]+$/.test(name)) out[name] = level;
  }
  return out;
}


/**
 * `POST /app/installations/{id}/access_tokens`: a token for these repositories
 * (names, on the installation's account; all when left out) with these
 * permissions, valid for an hour.
 */
export async function createInstallationToken(
  keys: GitHubAppKeys,
  installationId: number,
  request: { repositories?: string[]; permissions: GitHubPermissions | Record<string, string> },
  options: Options = {}
): Promise<{ token: string; expiresAt: Date }> {
  const response = await call(
    `/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      auth: `Bearer ${appJwt(keys)}`,
      body: {
        ...(request.repositories && { repositories: request.repositories }),
        permissions: request.permissions,
      },
    },
    options
  );
  if (response.status === 404) {
    throw new GitHubAppError("The GitHub App isn't installed there anymore.", 404);
  }
  if (response.status === 422) {
    const message = await errorMessage(response);
    // "The permissions requested are not granted to this installation.": the
    // app asks for a permission its installation's owner hasn't approved yet.
    if (/permission/i.test(message)) {
      const asked = Object.entries(request.permissions)
        .map(([name, level]) => `${name}: ${level}`)
        .join(", ");
      throw new GitHubAppError(
        `The GitHub App's installation hasn't granted every permission ApexBuild asked for (${asked}). An owner of the account can approve the app's updated permissions on GitHub, in the installation's settings.`,
        422,
        "permissions"
      );
    }
    if (request.repositories?.length && (/repositor/i.test(message) || !message)) {
      throw new GitHubAppError(
        `${request.repositories.join(", ")} isn't one of the repositories the GitHub App can access. Choose it on GitHub (Workspace → Repositories → Manage on GitHub).`,
        422
      );
    }
    throw new GitHubAppError(`GitHub refused the token${message ? `: ${message}` : "."}`, 422);
  }
  if (!response.ok) throw await apiError(response);
  const body = (await response.json().catch(() => null)) as { token?: unknown; expires_at?: unknown } | null;
  const expiresAt = typeof body?.expires_at === "string" ? new Date(body.expires_at) : null;
  if (typeof body?.token !== "string" || !expiresAt || Number.isNaN(expiresAt.getTime())) {
    throw new GitHubAppError("GitHub sent a token ApexBuild doesn't understand.", 502);
  }
  return { token: body.token, expiresAt };
}

/** Uninstall the app. False when it wasn't installed (404). */
export async function deleteInstallation(
  keys: GitHubAppKeys,
  installationId: number,
  options: Options = {}
): Promise<boolean> {
  const response = await call(
    `/app/installations/${installationId}`,
    { method: "DELETE", auth: `Bearer ${appJwt(keys)}` },
    options
  );
  if (response.status === 404) return false;
  if (!response.ok) throw await apiError(response);
  return true;
}

// ---------------------------------------------------------------------------
// Pull requests

/** A token minted for one repository, sent as `Authorization: Bearer`. */
export type GitHubApiToken = { token: string };

/** The repository a pull request belongs to, as GitHub names it. */
export type GitHubRepositoryRef = { owner: string; repo: string };

export type GitHubPullRequest = {
  number: number;
  /** `https://github.com/owner/repo/pull/12`. */
  url: string;
  title: string;
  state: "open" | "closed";
  draft: boolean;
  /** Whether it was merged (only ever true with a closed state). */
  merged: boolean;
  /**
   * GitHub's `mergeable`. It computes it lazily: null right after a push or
   * while it works, false for conflicts or a blocked pull request.
   */
  mergeable: boolean | null;
  /** `clean`, `dirty` (conflicts), `blocked` (checks or reviews), `unknown`… */
  mergeableState: string;
  /** Branch names, without the `owner:` prefix. */
  head: string;
  base: string;
};

/** Path of a repository, relative to api.github.com. */
export function repositoryPath({ owner, repo }: GitHubRepositoryRef, rest = "") {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${rest}`;
}

/** Path of a repository's pull requests, relative to api.github.com. */
function pullsPath(ref: GitHubRepositoryRef, rest = "") {
  return repositoryPath(ref, `/pulls${rest}`);
}

function toPullRequest(body: unknown): GitHubPullRequest | null {
  const item = body as Record<string, unknown> | null;
  const head = item?.head as { ref?: unknown } | undefined;
  const base = item?.base as { ref?: unknown } | undefined;
  const ok =
    typeof item?.number === "number" &&
    typeof item.html_url === "string" &&
    typeof item.title === "string" &&
    (item.state === "open" || item.state === "closed") &&
    typeof head?.ref === "string" &&
    typeof base?.ref === "string";
  if (!ok) return null;
  const mergeable =
    item!.mergeable === true ? true : item!.mergeable === false ? false : null;
  return {
    number: item!.number as number,
    url: item!.html_url as string,
    title: item!.title as string,
    state: item!.state as "open" | "closed",
    draft: item!.draft === true,
    merged: item!.merged === true || item!.merged_at != null,
    mergeable,
    mergeableState: typeof item!.mergeable_state === "string" ? item!.mergeable_state : "unknown",
    head: head!.ref as string,
    base: base!.ref as string,
  };
}

/**
 * Whether a pull request's branches conflict, as opposed to GitHub blocking
 * it for something else (failing checks, a missing review, a draft). Only
 * conflicts are worth a subagent: the rest is the repository's rules.
 */
export function hasConflicts(pr: GitHubPullRequest): boolean {
  if (pr.mergeable !== false) return false;
  return pr.mergeableState !== "blocked";
}

/** `GET /repos/{owner}/{repo}/pulls/{number}`. */
export async function getPullRequest(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { number: number },
  options: Options = {}
): Promise<GitHubPullRequest> {
  const response = await call(
    pullsPath(request, `/${request.number}`),
    { auth: `Bearer ${auth.token}` },
    options
  );
  if (response.status === 404) {
    throw new GitHubAppError("That pull request isn't on GitHub anymore.", 404);
  }
  if (!response.ok) throw await apiError(response);
  const pr = toPullRequest(await response.json().catch(() => null));
  if (!pr) throw new GitHubAppError("GitHub sent a pull request ApexBuild doesn't understand.", 502);
  return pr;
}

/**
 * `GET /repos/{owner}/{repo}/pulls?head=owner:branch&state=open`: the open
 * pull request from `head`, if there is one.
 */
export async function findPullRequest(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { head: string; base?: string },
  options: Options = {}
): Promise<GitHubPullRequest | null> {
  const url = new URL(pullsPath(request), GITHUB_API);
  url.searchParams.set("head", `${request.owner}:${request.head}`);
  url.searchParams.set("state", "open");
  if (request.base) url.searchParams.set("base", request.base);
  const response = await call(`${url.pathname}${url.search}`, { auth: `Bearer ${auth.token}` }, options);
  if (!response.ok) throw await apiError(response);
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body)) {
    throw new GitHubAppError("GitHub sent a response ApexBuild doesn't understand.", 502);
  }
  for (const item of body as unknown[]) {
    const pr = toPullRequest(item);
    if (pr) return pr;
  }
  return null;
}

/**
 * `POST /repos/{owner}/{repo}/pulls`: open a pull request from `head` into
 * `base`. GitHub answers 422 when one from that head already exists; the
 * caller finds it with `findPullRequest` rather than trying to parse the
 * message.
 */
export async function createPullRequest(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { head: string; base: string; title: string; body?: string },
  options: Options = {}
): Promise<GitHubPullRequest> {
  const response = await call(
    pullsPath(request),
    {
      method: "POST",
      auth: `Bearer ${auth.token}`,
      body: {
        title: request.title,
        head: request.head,
        base: request.base,
        ...(request.body ? { body: request.body } : {}),
      },
    },
    options
  );
  if (response.status === 422) {
    const body = (await response.json().catch(() => null)) as ErrorBody;
    throw new GitHubAppError(pullRequestRefusal(body, request), 422);
  }
  if (!response.ok) throw await apiError(response);
  const pr = toPullRequest(await response.json().catch(() => null));
  if (!pr) throw new GitHubAppError("GitHub sent a pull request ApexBuild doesn't understand.", 502);
  return pr;
}

export type MergeMethod = "merge" | "squash" | "rebase";

/** What GitHub said about a merge: it happened, or why it didn't. */
export type MergePullRequestResult =
  | { merged: true; sha: string; message: string }
  /** `conflict`: the branches conflict. `blocked`: checks, reviews or branch protection. `not-ready`: head moved or GitHub needs a retry. */
  | { merged: false; reason: "conflict" | "blocked" | "not-ready"; message: string };

/**
 * `PUT /repos/{owner}/{repo}/pulls/{number}/merge`. A refusal is a result,
 * not an error: a 405 for conflicts starts a subagent. Network failures,
 * rate limits and auth errors still throw.
 */
export async function mergePullRequest(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & {
    number: number;
    method?: MergeMethod;
    /** Refuse (`not-ready`) unless this is the head commit. */
    sha?: string;
  },
  options: Options = {}
): Promise<MergePullRequestResult> {
  const response = await call(
    pullsPath(request, `/${request.number}/merge`),
    {
      method: "PUT",
      auth: `Bearer ${auth.token}`,
      body: {
        ...(request.method && { merge_method: request.method }),
        ...(request.sha && { sha: request.sha }),
      },
    },
    options
  );
  if (response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { merged?: unknown; sha?: unknown; message?: unknown }
      | null;
    if (body?.merged === true) {
      return {
        merged: true,
        sha: typeof body.sha === "string" ? body.sha : "",
        message: typeof body.message === "string" ? body.message : "Merged",
      };
    }
    // GitHub can answer 200 with merged: false ("Pull Request is not mergeable").
    return { merged: false, reason: "conflict", message: "GitHub couldn't merge the pull request." };
  }
  const message = await errorMessage(response);
  if (response.status === 405) {
    return /not mergeable|conflict/i.test(message)
      ? {
          merged: false,
          reason: "conflict",
          message: "The branch conflicts with the base branch.",
        }
      : {
          merged: false,
          reason: "blocked",
          message: message || "GitHub won't merge the pull request: a rule or check blocks it.",
        };
  }
  if (response.status === 409) {
    return {
      merged: false,
      reason: "not-ready",
      message: "The branch changed while GitHub merged it. Try again.",
    };
  }
  if (response.status === 403 || response.status === 404) {
    return {
      merged: false,
      reason: "blocked",
      message: message || "GitHub refused to merge the pull request.",
    };
  }
  if (response.status === 422) {
    return { merged: false, reason: "not-ready", message: message || "GitHub couldn't merge it yet." };
  }
  throw await apiError(response);
}

/**
 * What GitHub said about `mergeBranch`: the base branch moved, or why it
 * didn't. A 204 means the head was already in the base branch.
 */
export type MergeBranchResult =
  | { merged: true; sha: string | null; message: string }
  /**
   * `conflict`: the branches conflict. `blocked`: branch protection, checks
   * or reviews. `missing`: GitHub's 404, the base (or the head) doesn't exist
   * (or the token can't see the repository).
   */
  | { merged: false; reason: "conflict" | "blocked" | "missing"; message: string };

/**
 * `POST /repos/{owner}/{repo}/merges`: merge `head` into `base` with no pull
 * request. This is how automatic merges land a session's
 * branch when the repository allows it; a refusal is a result, like
 * `mergePullRequest`'s.
 */
export async function mergeBranch(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { base: string; head: string; commitMessage?: string },
  options: Options = {}
): Promise<MergeBranchResult> {
  const response = await call(
    repositoryPath(request, "/merges"),
    {
      method: "POST",
      auth: `Bearer ${auth.token}`,
      body: {
        base: request.base,
        head: request.head,
        ...(request.commitMessage ? { commit_message: request.commitMessage } : {}),
      },
    },
    options
  );
  // 204: the base branch already has every commit of the head.
  if (response.status === 204) {
    return { merged: true, sha: null, message: "The base branch already has the branch's commits." };
  }
  if (response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { sha?: unknown; message?: unknown }
      | null;
    return {
      merged: true,
      sha: typeof body?.sha === "string" ? body.sha : null,
      message:
        typeof body?.message === "string" && body.message
          ? body.message
          : `Merged ${request.head} into ${request.base}.`,
    };
  }
  const message = await errorMessage(response);
  if (response.status === 409) {
    return /conflict/i.test(message)
      ? { merged: false, reason: "conflict", message: "The branch conflicts with the base branch." }
      : {
          merged: false,
          reason: "blocked",
          message: message || "GitHub won't update the base branch: a rule or check blocks it.",
        };
  }
  if (response.status === 404) {
    return {
      merged: false,
      reason: "missing",
      message: message || "GitHub doesn't know the base branch or the head.",
    };
  }
  if (response.status === 403 || response.status === 405 || response.status === 422) {
    return {
      merged: false,
      reason: "blocked",
      message: message || "GitHub refused to update the base branch.",
    };
  }
  throw await apiError(response);
}

/**
 * What GitHub said about `createBranch`: the branch exists now, it already
 * did, or why it can't be made.
 */
export type CreateBranchResult =
  | { created: true }
  | { created: false; reason: "exists" | "blocked"; message: string };

/**
 * `POST /repos/{owner}/{repo}/git/refs`: a new branch at `sha`. A subagent's
 * work lands on a manager branch that was never pushed this way: the branch
 * starts at the subagent's commit, which is what merging it would give.
 */
export async function createBranch(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { branch: string; sha: string },
  options: Options = {}
): Promise<CreateBranchResult> {
  const response = await call(
    repositoryPath(request, "/git/refs"),
    {
      method: "POST",
      auth: `Bearer ${auth.token}`,
      body: { ref: `refs/heads/${request.branch}`, sha: request.sha },
    },
    options
  );
  if (response.ok) return { created: true };
  const message = await errorMessage(response);
  // 422 "Reference already exists"; other 422s are a bad name or SHA.
  if (response.status === 422 && /already exists/i.test(message)) {
    return { created: false, reason: "exists", message };
  }
  if (response.status === 403 || response.status === 404 || response.status === 409 || response.status === 422) {
    return {
      created: false,
      reason: "blocked",
      message: message || `GitHub refused to create ${request.branch}.`,
    };
  }
  throw await apiError(response);
}

/**
 * What GitHub said about `deleteBranch`: gone, already gone, or why it stays.
 * `missing` is a success for the caller: the branch is not there any more.
 */
export type DeleteBranchResult =
  | { deleted: true; message: string }
  | { deleted: false; reason: "missing" | "blocked"; message: string };

/** A branch name as the path GitHub accepts: every segment encoded, slashes kept. */
const branchPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

/**
 * `GET /repos/{owner}/{repo}/git/ref/heads/{branch}`: the commit a branch
 * points at, or null when GitHub has no such branch (or the token can't see
 * the repository). Deleting a branch is only safe while it still holds the
 * merged commit, so `deleteBranch` callers read it first.
 */
export async function branchSha(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { branch: string },
  options: Options = {}
): Promise<string | null> {
  const response = await call(
    repositoryPath(request, `/git/ref/heads/${branchPath(request.branch)}`),
    { auth: `Bearer ${auth.token}` },
    options
  );
  if (response.status === 404 || response.status === 409) return null;
  if (!response.ok) throw await apiError(response);
  const body = (await response.json().catch(() => null)) as
    | { object?: { sha?: unknown } }
    | null;
  return typeof body?.object?.sha === "string" ? body.object.sha : null;
}

/**
 * `DELETE /repos/{owner}/{repo}/git/refs/heads/{branch}`: the branch is gone. Its commits stay: they are in the branch it was
 * merged into, and a repository that keeps them keeps them here too.
 */
export async function deleteBranch(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { branch: string },
  options: Options = {}
): Promise<DeleteBranchResult> {
  const response = await call(
    repositoryPath(request, `/git/refs/heads/${branchPath(request.branch)}`),
    { method: "DELETE", auth: `Bearer ${auth.token}` },
    options
  );
  // 204 No Content: deleted.
  if (response.ok) return { deleted: true, message: `Deleted ${request.branch}.` };
  const message = await errorMessage(response);
  if (response.status === 404 || (response.status === 422 && /not exist|not found/i.test(message))) {
    return {
      deleted: false,
      reason: "missing",
      message: message || `GitHub doesn't have ${request.branch}.`,
    };
  }
  // A protected branch, or a token that may not delete refs.
  if (response.status === 403 || response.status === 409 || response.status === 422) {
    return {
      deleted: false,
      reason: "blocked",
      message: message || `GitHub refused to delete ${request.branch}.`,
    };
  }
  throw await apiError(response);
}

// ---------------------------------------------------------------------------
// Acting as the user, once: which installations may they connect?

/** What the OAuth client sends to GitHub. */
export type GitHubAppClient = { clientId: string; clientSecret: string };

/** GitHub's page where the user authorizes the app; it answers at once after the first time. */
export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const url = new URL("/login/oauth/authorize", GITHUB);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

/** Exchange the authorization code for a user token. The client secret only goes to github.com. */
export async function exchangeUserCode(
  client: GitHubAppClient,
  code: string,
  redirectUri: string,
  { fetch: fetchImpl = fetch, signal }: Options = {}
): Promise<string> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(new URL("/login/oauth/access_token", GITHUB), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "ApexBuild",
      },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code,
        redirect_uri: redirectUri,
      }).toString(),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (timeout.aborted) throw new GitHubAppError("GitHub didn't answer in time. Try again.", 504);
    throw new GitHubAppError("Couldn't reach GitHub. Check the server's network and try again.", 502);
  }
  const body = (await response.json().catch(() => null)) as
    | { access_token?: unknown; error?: unknown; error_description?: unknown }
    | null;
  if (!response.ok || typeof body?.access_token !== "string") {
    const reason = typeof body?.error_description === "string" ? ` ${body.error_description}` : "";
    throw new GitHubAppError(`GitHub didn't authorize the app.${reason} Connect GitHub again.`, 422);
  }
  return body.access_token;
}

/** The ids of the app's installations the user can access, with their token. */
export async function listUserInstallationIds(userToken: string, options: Options = {}): Promise<number[]> {
  const ids: number[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await call(
      `/user/installations?per_page=100&page=${page}`,
      { auth: `Bearer ${userToken}` },
      options
    );
    if (!response.ok) throw await apiError(response);
    const body = (await response.json().catch(() => null)) as { installations?: unknown } | null;
    if (!Array.isArray(body?.installations)) {
      throw new GitHubAppError("GitHub sent a response ApexBuild doesn't understand.", 502);
    }
    for (const item of body.installations as { id?: unknown }[]) {
      if (typeof item?.id === "number") ids.push(item.id);
    }
    if (body.installations.length < 100) break;
  }
  return ids;
}

/** Revoke a user token once it has served its purpose. */
export async function revokeUserToken(
  client: GitHubAppClient,
  userToken: string,
  options: Options = {}
): Promise<void> {
  const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64");
  const response = await call(
    `/applications/${encodeURIComponent(client.clientId)}/token`,
    { method: "DELETE", auth: `Basic ${basic}`, body: { access_token: userToken } },
    options
  );
  if (!response.ok && response.status !== 404) throw await apiError(response);
}

// ---------------------------------------------------------------------------
// Requests

/**
 * One request to api.github.com. A redirect is an error, because it would take
 * the token along, unless the caller handles it (`redirect: "manual"`).
 */
export async function call(
  path: string,
  init: { method?: string; auth?: string; body?: unknown; redirect?: "error" | "manual" },
  { fetch: fetchImpl = fetch, signal }: Options
): Promise<Response> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ApexBuild",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (init.auth) headers.Authorization = init.auth;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  try {
    return await fetchImpl(new URL(path, GITHUB_API), {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      redirect: init.redirect ?? "error",
      signal: abort,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (timeout.aborted) throw new GitHubAppError("GitHub didn't answer in time. Try again.", 504);
    throw new GitHubAppError("Couldn't reach GitHub. Check the server's network and try again.", 502);
  }
}

/** An error response's body: `errors` is what a 422 says beyond "Validation Failed". */
type ErrorBody = { message?: unknown; errors?: unknown } | null;

async function errorMessage(response: Response): Promise<string> {
  return describeError((await response.json().catch(() => null)) as ErrorBody);
}

/**
 * GitHub's message and the details in `errors[]`: a 422's message is only
 * "Validation Failed", and the reason ("No commits between main and x") is
 * in the details.
 */
function describeError(body: ErrorBody): string {
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  const details = Array.isArray(body?.errors)
    ? (body.errors as unknown[]).map(errorDetail).filter(Boolean)
    : [];
  const raw = details.length
    ? `${message ? `${message}: ` : ""}${details.join("; ")}`
    : message;
  return raw.length > MESSAGE_LIMIT ? `${raw.slice(0, MESSAGE_LIMIT)}…` : raw;
}

function errorDetail(item: unknown): string {
  if (typeof item === "string") return item.trim();
  const error = item as { message?: unknown; field?: unknown; code?: unknown } | null;
  if (typeof error?.message === "string" && error.message.trim()) return error.message.trim();
  if (typeof error?.field === "string" && typeof error.code === "string") {
    return `${error.field} is ${error.code.replace(/_/g, " ")}`;
  }
  return typeof error?.code === "string" ? error.code.replace(/_/g, " ") : "";
}

/** `errors[]` names `field` with code `invalid`: GitHub has no such branch. */
function invalidField(body: ErrorBody, field: string): boolean {
  if (!Array.isArray(body?.errors)) return false;
  return (body.errors as unknown[]).some((item) => {
    const error = item as { field?: unknown; code?: unknown } | null;
    return error?.field === field && error.code === "invalid";
  });
}

/** Why GitHub refused to open a pull request, in terms of the branches. */
function pullRequestRefusal(body: ErrorBody, { head, base }: { head: string; base: string }): string {
  const said = describeError(body);
  if (head === base) {
    return `GitHub didn't open the pull request: the session's branch is ${head}, the same as its base branch.`;
  }
  if (/no commits between/i.test(said)) {
    return `GitHub didn't open the pull request: ${head} has no commits that ${base} doesn't, so there is nothing to merge. Its work may already be in ${base}.`;
  }
  if (/not all refs are readable/i.test(said)) {
    return `GitHub didn't open the pull request: the token can't read ${head} or ${base}. It needs read access to the repository's contents as well as pull requests.`;
  }
  if (invalidField(body, "head")) {
    return `GitHub didn't open the pull request: the branch ${head} isn't on GitHub. It may have been deleted after a merge; the agent pushes it again when it works on it.`;
  }
  if (invalidField(body, "base")) {
    return `GitHub didn't open the pull request: the base branch ${base} isn't on GitHub.`;
  }
  return said
    ? `GitHub didn't open the pull request: ${said}`
    : "GitHub didn't open the pull request. Check that the branch has commits the base branch doesn't.";
}

export async function apiError(response: Response): Promise<GitHubAppError> {
  const message = await errorMessage(response);
  if (response.status === 401) {
    return new GitHubAppError(
      "GitHub rejected the app's key. If the app was deleted on GitHub, connect GitHub again.",
      422
    );
  }
  if (response.status === 403 && /suspend/i.test(message)) {
    return new GitHubAppError("The GitHub App's installation is suspended. Unsuspend it on GitHub.", 422);
  }
  const rateLimited =
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(message)));
  if (rateLimited) return new GitHubAppError("GitHub's rate limit for the app is used up. Try again later.", 429);
  if (response.status >= 500) return new GitHubAppError("GitHub is having trouble. Try again in a moment.", 502);
  return new GitHubAppError(
    `GitHub answered ${response.status}${message ? `: ${message}` : "."}`,
    response.status === 403 || response.status === 422 ? 422 : 502
  );
}
