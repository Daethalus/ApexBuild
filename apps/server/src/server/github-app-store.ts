// The server's GitHub App and people's connections to its installations:
// creating the app through the manifest flow, proving which installations a
// user may connect to their git access, and minting
// the tokens git and the settings page use. Keys and
// secrets are encrypted before they reach the database and never leave the
// backend.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { countDistinct, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import type {
  CreateGitHubAppInput,
  GitAuth,
  GitHubAppInstallation,
  GitHubAppManifestForm,
  GitHubAppSummary,
  GitHubInstallationInfo,
} from "@apex/protocol/git";

import { cookieName } from "../lib/auth/constants.ts";

import { db, isUniqueViolation, isUuid } from "./db/index.ts";
import {
  gitCredentials,
  githubApp,
  type GitHubAppRow,
  githubInstallations,
  type GitHubInstallationRow,
} from "./db/schema.ts";
import { GitStoreError } from "./git-store-error.ts";
import {
  APP_NAME_LIMIT,
  authorizeUrl,
  convertManifest,
  createInstallationToken,
  defaultAppName,
  deleteInstallation,
  exchangeUserCode,
  getInstallation,
  getInstallationPermissions,
  GitHubAppError,
  type GitHubAppClient,
  type GitHubAppKeys,
  gitHubAppManifest,
  gitHubAppUrls,
  type GitHubInstallation,
  type GitHubPermissions,
  listAppInstallations,
  listUserInstallationIds,
  manifestFormAction,
  normalizeOrganization,
  revokeUserToken,
} from "./github-app.ts";
import { directorPermissions } from "./github-api.ts";
import { decryptSecret, encryptSecret, SecretError } from "./secrets.ts";

// The four cookies are set with `cookieAttributes()` (`Path=/`, like every
// ApexBuild cookie): a `__Host-` name can have no narrower path.
/** Ties GitHub's redirect after creating the app to the admin who started it. */
export const GITHUB_APP_STATE_COOKIE = cookieName("apex_github_app_state");
/** `<userId>.<state>`: the user connecting GitHub, and the state to check on the way back. */
export const GITHUB_CONNECT_COOKIE = cookieName("apex_github_connect");
/** `settings` or `onboarding`: where a round trip through GitHub lands, connecting it or creating the app. */
export const GITHUB_RETURN_COOKIE = cookieName("apex_github_return");
/**
 * The installation ids a user may connect, encrypted and sealed to that user
 * (`sealInstallationIds`), so another account's cookie doesn't open.
 */
export const GITHUB_INSTALLATIONS_COOKIE = cookieName("apex_github_installations");
/** GitHub's manifest code works for an hour; installing can take a while too. */
export const GITHUB_STATE_TTL_SECONDS = 3600;
export const GITHUB_INSTALLATIONS_TTL_SECONDS = 900;

/** Where Settings → Git access lives. */
export const GIT_ACCESS_PATH = "/settings/git-access";
/** Where the server's GitHub App lives. */
export const GITHUB_APP_PATH = "/settings/github-app";
/** Where the welcome setup lives. */
export const ONBOARDING_PATH = "/onboarding";

/**
 * The destination of a round trip through GitHub: the welcome setup when it
 * started there, otherwise `settings`, the page it is about. Nothing else is
 * accepted (from `returnTo` or the return cookie), so it can't become an open
 * redirect.
 */
export function gitHubReturnPath(value: unknown, settings: string): string {
  return value === ONBOARDING_PATH || value === "onboarding" ? ONBOARDING_PATH : settings;
}

/** The return cookie's value for a destination; no slashes, safe in a cookie. */
export function gitHubReturnCookieValue(path: string): string {
  return path === ONBOARDING_PATH ? "onboarding" : "settings";
}

/** Git's Basic-auth user name for an installation token. */
const TOKEN_USERNAME = "x-access-token";
/** A cached token is reused while it has this long left: longer than any git operation. */
const MIN_TOKEN_LIFE_MS = 10 * 60_000;
const TOKEN_CACHE_LIMIT = 500;
/** More installation ids than this don't fit the chooser's cookie. */
const MAX_CHOICES = 200;
const SINGLETON_ID = 1;

const appContext = (row: Pick<GitHubAppRow, "appId">, secret: "private_key" | "client_secret" | "webhook_secret") =>
  `github_app:${row.appId}:${secret}`;
const installationsContext = (userId: string) => `github_installations:user:${userId}`;

const NO_APP_MESSAGE = "A server admin needs to create the GitHub App first, in Settings → GitHub App.";

function rethrow(err: unknown): never {
  if (err instanceof GitHubAppError || err instanceof SecretError) {
    throw new GitStoreError(err.message, err.status);
  }
  throw err;
}

/** A random state for a redirect through GitHub. */
export const newState = () => randomBytes(24).toString("base64url");

/** Compare a cookie with what it should hold, in constant time. */
export function cookieMatches(cookie: string | null, expected: string): boolean {
  if (!cookie) return false;
  const a = Buffer.from(cookie);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// The server's app

export async function getGitHubApp(): Promise<GitHubAppRow | null> {
  const [row] = await db().select().from(githubApp).where(eq(githubApp.id, SINGLETON_ID));
  return row ?? null;
}

export function toGitHubAppSummary(row: GitHubAppRow): GitHubAppSummary {
  return {
    slug: row.slug,
    name: row.name,
    owner: row.ownerLogin,
    ownerType: row.ownerType,
    public: row.public,
    appUrl: `https://github.com/apps/${row.slug}`,
    settingsUrl:
      row.ownerType === "Organization"
        ? `https://github.com/organizations/${row.ownerLogin}/settings/apps/${row.slug}`
        : `https://github.com/settings/apps/${row.slug}`,
    installUrl: `https://github.com/apps/${row.slug}/installations/new`,
  };
}

/** False when the app's key can't be decrypted with the current secrets key. */
export function gitHubAppReadable(row: GitHubAppRow): boolean {
  try {
    decryptSecret(row.privateKeyCiphertext, appContext(row, "private_key"));
    return true;
  } catch {
    return false;
  }
}

function keysOf(row: GitHubAppRow): GitHubAppKeys {
  return {
    clientId: row.clientId,
    privateKey: decryptSecret(row.privateKeyCiphertext, appContext(row, "private_key")),
  };
}

function clientOf(row: GitHubAppRow): GitHubAppClient {
  return {
    clientId: row.clientId,
    clientSecret: decryptSecret(row.clientSecretCiphertext, appContext(row, "client_secret")),
  };
}

async function requireApp(): Promise<GitHubAppRow> {
  const row = await getGitHubApp();
  if (!row) throw new GitStoreError(NO_APP_MESSAGE, 409);
  return row;
}

/** Where an installation's account chooses its repositories. */
export function manageUrl(installation: { id: number; account: string; accountType: string }): string {
  return installation.accountType === "Organization"
    ? `https://github.com/organizations/${installation.account}/settings/installations/${installation.id}`
    : `https://github.com/settings/installations/${installation.id}`;
}

export function toInstallationInfo(row: GitHubInstallationRow): GitHubInstallationInfo {
  return {
    account: row.accountLogin,
    accountType: row.accountType,
    repositorySelection: row.repositorySelection,
    suspended: row.suspended,
    manageUrl: manageUrl({ id: row.installationId, account: row.accountLogin, accountType: row.accountType }),
    allowWorkflowChanges: row.allowWorkflowChanges,
  };
}

const createSchema = z.object({
  organization: z.string().trim().max(39).optional(),
  name: z.string().trim().max(APP_NAME_LIMIT, `GitHub allows ${APP_NAME_LIMIT} characters.`).optional(),
  public: z.boolean().optional(),
});

/**
 * Start creating the server's app: the form the browser posts to GitHub, and
 * the state the route keeps in a cookie. Nothing is stored until GitHub sends
 * the admin back with a code (`completeGitHubApp`).
 */
export async function startGitHubApp(
  body: unknown,
  origin: string
): Promise<{ state: string; isPublic: boolean; form: GitHubAppManifestForm }> {
  if (await getGitHubApp()) {
    throw new GitStoreError("This server already has a GitHub App. Delete it first to create another.", 409);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new GitStoreError("Invalid JSON body", 400);
  }
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) throw new GitStoreError(z.prettifyError(parsed.error), 400);
  const input = parsed.data as CreateGitHubAppInput;

  try {
    // Fail now, not after the admin created the app on GitHub, if the key
    // can't be stored.
    encryptSecret("check", "github_app:check");
    const organization = normalizeOrganization(input.organization);
    const state = newState();
    const isPublic = input.public ?? true;
    const manifest = gitHubAppManifest({
      origin,
      name: input.name?.trim() || defaultAppName(origin),
      public: isPublic,
    });
    return {
      state,
      isPublic,
      form: { action: manifestFormAction(organization, state), manifest: JSON.stringify(manifest) },
    };
  } catch (err) {
    rethrow(err);
  }
}

/**
 * GitHub created the app: exchange its code for the app's id and key, and
 * store them. `isPublic` is what the admin asked for in the manifest; GitHub
 * doesn't send it back.
 */
export async function completeGitHubApp(userId: string, code: string, isPublic: boolean): Promise<GitHubAppRow> {
  if (await getGitHubApp()) throw new GitStoreError("This server already has a GitHub App.", 409);
  let app;
  let encrypted;
  try {
    app = await convertManifest(code);
    const context = { appId: app.appId };
    encrypted = {
      privateKey: encryptSecret(app.privateKey, appContext(context, "private_key")),
      clientSecret: encryptSecret(app.clientSecret, appContext(context, "client_secret")),
      webhookSecret: app.webhookSecret
        ? encryptSecret(app.webhookSecret, appContext(context, "webhook_secret"))
        : null,
    };
  } catch (err) {
    rethrow(err);
  }

  const [row] = await db()
    .insert(githubApp)
    .values({
      id: SINGLETON_ID,
      appId: app.appId,
      slug: app.slug,
      name: app.name,
      clientId: app.clientId,
      ownerLogin: app.owner.login,
      ownerType: app.owner.type,
      public: isPublic,
      privateKeyCiphertext: encrypted.privateKey,
      clientSecretCiphertext: encrypted.clientSecret,
      webhookSecretCiphertext: encrypted.webhookSecret,
      createdBy: isUuid(userId) ? userId : null,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new GitStoreError("This server already has a GitHub App.", 409);
  return row;
}

/**
 * Delete the server's app: uninstall it everywhere (best effort; the key goes
 * with the row), remove everyone's connections, then the app.
 */
export async function deleteGitHubApp(): Promise<{ connections: number }> {
  const row = await requireApp();
  try {
    const keys = keysOf(row);
    for (const installation of await listAppInstallations(keys)) {
      await deleteInstallation(keys, installation.id).catch((err: unknown) => {
        console.warn(
          `[github-app] couldn't uninstall from ${installation.account}: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }
  } catch (err) {
    console.warn(`[github-app] couldn't list installations to uninstall: ${err instanceof Error ? err.message : String(err)}`);
  }
  const connections = await db().transaction(async (tx) => {
    const removed = await tx
      .delete(gitCredentials)
      .where(eq(gitCredentials.kind, "github-app"))
      .returning({ id: gitCredentials.id });
    await tx.delete(githubApp).where(eq(githubApp.id, SINGLETON_ID));
    return removed.length;
  });
  tokenCache().clear();
  return { connections };
}

/** Every installation of the server's app, with how many people connected each. */
export async function listGitHubAppInstallations(): Promise<GitHubAppInstallation[]> {
  const row = await requireApp();
  let installations: GitHubInstallation[];
  try {
    installations = await listAppInstallations(keysOf(row));
  } catch (err) {
    rethrow(err);
  }
  const counts = new Map(
    (
      await db()
        .select({ installationId: githubInstallations.installationId, users: countDistinct(githubInstallations.userId) })
        .from(githubInstallations)
        .groupBy(githubInstallations.installationId)
    ).map((r) => [r.installationId, Number(r.users)])
  );
  return installations.map((installation) => ({
    ...installation,
    manageUrl: manageUrl(installation),
    users: counts.get(installation.id) ?? 0,
    connected: false,
  }));
}

// ---------------------------------------------------------------------------
// Connecting a user's GitHub

/** Where to send a user to authorize the app, and the state to check on the way back. */
export async function connectStart(origin: string): Promise<{ state: string; url: string }> {
  const row = await requireApp();
  const state = newState();
  return { state, url: authorizeUrl(row.clientId, gitHubAppUrls(origin).authorized, state) };
}

/**
 * The user authorized the app: read which of its installations they can
 * access, then revoke their token. Only the ids are kept.
 */
export async function connectAuthorized(code: string, origin: string): Promise<number[]> {
  const row = await requireApp();
  try {
    const client = clientOf(row);
    const token = await exchangeUserCode(client, code, gitHubAppUrls(origin).authorized);
    try {
      return (await listUserInstallationIds(token)).slice(0, MAX_CHOICES);
    } finally {
      await revokeUserToken(client, token).catch((err: unknown) => {
        console.warn(`[github-app] couldn't revoke a user token: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  } catch (err) {
    rethrow(err);
  }
}

/** The installation ids, encrypted for the chooser's cookie and bound to the user. */
export function sealInstallationIds(userId: string, ids: number[]): string {
  try {
    return encryptSecret(
      JSON.stringify({ ids, exp: Date.now() + GITHUB_INSTALLATIONS_TTL_SECONDS * 1000 }),
      installationsContext(userId)
    );
  } catch (err) {
    rethrow(err);
  }
}

/** The ids from the chooser's cookie, or null when it is missing, expired, or not this user's. */
export function openInstallationIds(userId: string, cookie: string | null): number[] | null {
  if (!cookie) return null;
  try {
    const value = JSON.parse(decryptSecret(cookie, installationsContext(userId))) as {
      ids?: unknown;
      exp?: unknown;
    };
    if (typeof value.exp !== "number" || value.exp < Date.now() || !Array.isArray(value.ids)) return null;
    return value.ids.filter((id): id is number => typeof id === "number");
  } catch {
    return null;
  }
}

/** The installations a user may connect, with the ones they connected already marked. */
export async function connectChoices(userId: string, ids: number[]): Promise<GitHubAppInstallation[]> {
  const row = await requireApp();
  if (!ids.length) return [];
  let installations: GitHubInstallation[];
  try {
    installations = await listAppInstallations(keysOf(row));
  } catch (err) {
    rethrow(err);
  }
  const allowed = new Set(ids);
  const connected = new Set(
    (
      await db()
        .select({ installationId: githubInstallations.installationId })
        .from(githubInstallations)
        .where(eq(githubInstallations.userId, userId))
    ).map((r) => r.installationId)
  );
  return installations
    .filter((installation) => allowed.has(installation.id))
    .map((installation) => ({
      ...installation,
      manageUrl: manageUrl(installation),
      users: 0,
      connected: connected.has(installation.id),
    }));
}

/**
 * Connect an installation the user proved they may use to their own git
 * access. Returns the new credential's id.
 */
export async function connectInstallation(
  userId: string,
  allowedIds: number[],
  installationId: unknown
): Promise<string> {
  if (typeof installationId !== "number" || !Number.isSafeInteger(installationId)) {
    throw new GitStoreError("Choose an installation.", 400);
  }
  if (!allowedIds.includes(installationId)) {
    throw new GitStoreError(
      "ApexBuild can't tell that you may use that installation. Connect GitHub again.",
      403
    );
  }
  const row = await requireApp();
  let installation: GitHubInstallation | null;
  try {
    installation = await getInstallation(keysOf(row), installationId);
  } catch (err) {
    rethrow(err);
  }
  if (!installation) throw new GitStoreError("The GitHub App isn't installed there anymore.", 404);

  const existing = await db()
    .select({ name: gitCredentials.name, installationId: githubInstallations.installationId })
    .from(gitCredentials)
    .leftJoin(githubInstallations, eq(githubInstallations.credentialId, gitCredentials.id))
    .where(eq(gitCredentials.userId, userId));
  if (existing.some((r) => r.installationId === installationId)) {
    throw new GitStoreError(`You already connected GitHub (${installation.account}).`, 409);
  }
  const taken = new Set(existing.map((r) => r.name.toLowerCase()));
  const base = `GitHub (${installation.account})`;
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;

  const credentialId = randomUUID();
  try {
    await db().transaction(async (tx) => {
      await tx.insert(gitCredentials).values({
        id: credentialId,
        userId,
        kind: "github-app",
        name,
        host: "github.com",
        username: TOKEN_USERNAME,
        tokenCiphertext: null,
        tokenHint: null,
      });
      await tx.insert(githubInstallations).values({
        credentialId,
        userId,
        installationId: installation.id,
        accountLogin: installation.account,
        accountType: installation.accountType,
        repositorySelection: installation.repositorySelection,
        suspended: installation.suspended,
        connectedBy: isUuid(userId) ? userId : null,
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new GitStoreError(`You already connected GitHub (${installation.account}).`, 409);
    }
    throw err;
  }
  return credentialId;
}

// ---------------------------------------------------------------------------
// Keeping connections current

export async function installationFor(credentialId: string): Promise<GitHubInstallationRow | null> {
  if (!isUuid(credentialId)) return null;
  const [row] = await db()
    .select()
    .from(githubInstallations)
    .where(eq(githubInstallations.credentialId, credentialId));
  return row ?? null;
}

const uninstalledMessage = (account: string) =>
  `The GitHub App was uninstalled from ${account}. Disconnect it in Settings → Git access and connect GitHub again.`;

async function storeInstallation(installation: GitHubInstallation, where: ReturnType<typeof eq>) {
  await db()
    .update(githubInstallations)
    .set({
      accountLogin: installation.account,
      accountType: installation.accountType,
      repositorySelection: installation.repositorySelection,
      suspended: installation.suspended,
      updatedAt: new Date(),
    })
    .where(where);
}

/** Read a connection's installation from GitHub again. Throws `GitHubAppError` or `SecretError`. */
export async function refreshInstallation(credentialId: string): Promise<void> {
  const connection = await installationFor(credentialId);
  if (!connection) throw new GitHubAppError("The GitHub connection is gone.", 404);
  const app = await getGitHubApp();
  if (!app) throw new GitHubAppError(NO_APP_MESSAGE, 409);
  clearCachedTokens(credentialId);
  permissionsCache().delete(connection.installationId);
  const installation = await getInstallation(keysOf(app), connection.installationId);
  if (!installation) throw new GitHubAppError(uninstalledMessage(connection.accountLogin), 409);
  await storeInstallation(installation, eq(githubInstallations.credentialId, credentialId));
}

/**
 * GitHub's setup URL names an installation that changed. The id can be
 * forged, so this only re-reads, with the app's key, installations people
 * are already connected to.
 */
export async function refreshInstallationsById(installationId: number): Promise<void> {
  if (!Number.isSafeInteger(installationId)) return;
  const connections = await db()
    .select({ credentialId: githubInstallations.credentialId })
    .from(githubInstallations)
    .where(eq(githubInstallations.installationId, installationId));
  if (!connections.length) return;
  const app = await getGitHubApp();
  if (!app) return;
  const installation = await getInstallation(keysOf(app), installationId);
  if (!installation) return;
  for (const { credentialId } of connections) clearCachedTokens(credentialId);
  permissionsCache().delete(installationId);
  await storeInstallation(
    installation,
    inArray(
      githubInstallations.credentialId,
      connections.map((c) => c.credentialId)
    )
  );
}

export async function setAllowWorkflowChanges(credentialId: string, allow: boolean): Promise<void> {
  clearCachedTokens(credentialId);
  await db()
    .update(githubInstallations)
    .set({ allowWorkflowChanges: allow, updatedAt: new Date() })
    .where(eq(githubInstallations.credentialId, credentialId));
}

// ---------------------------------------------------------------------------
// Tokens

/** What a token is for: one repository's git operation, or listing the installation. */
export type GitHubAppPurpose = { repositoryUrl: string; access: "read" | "write" } | "list";

type CachedToken = { token: string; expiresAt: number };

// On globalThis, like the database, so the module instances Next.js creates
// per route share one cache.
const globalTokens = globalThis as unknown as { __apexGitHubTokens?: Map<string, CachedToken> };
const tokenCache = () => (globalTokens.__apexGitHubTokens ??= new Map());

export function clearCachedTokens(credentialId: string): void {
  const cache = tokenCache();
  for (const key of cache.keys()) if (key.startsWith(`${credentialId}|`)) cache.delete(key);
}

/** `owner` and `repo` of a github.com repository URL. */
function gitHubRepository(url: string): { owner: string; repo: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new GitHubAppError(`${url} isn't a GitHub repository URL.`, 400);
  }
  const segments = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
  if (parsed.host !== "github.com" || segments.length !== 2) {
    throw new GitHubAppError(`${url} isn't a GitHub repository URL.`, 400);
  }
  return { owner: segments[0], repo: segments[1] };
}

/**
 * Git credentials from a user's GitHub connection: a token limited to
 * the one repository and the permission the operation needs, or one that can list the installation. Throws
 * `GitHubAppError` or `SecretError`.
 */
export async function githubAppAuth(credentialId: string, purpose: GitHubAppPurpose): Promise<GitAuth> {
  if (purpose === "list") return mintToken(credentialId, undefined, { metadata: "read" });
  const permissions: GitHubPermissions =
    purpose.access === "write"
      ? { contents: "write" }
      : { contents: "read" };
  return mintToken(credentialId, purpose.repositoryUrl, permissions);
}

/**
 * A token for the GitHub API on one repository, with exactly these
 * permissions: what a pull request needs (`pull_requests: write` with
 * `contents: read` to open, `contents: write` to merge). Throws `GitHubAppError`.
 */
export async function githubAppApiAuth(
  credentialId: string,
  repositoryUrl: string,
  permissions: GitHubPermissions
): Promise<GitAuth> {
  return mintToken(credentialId, repositoryUrl, permissions);
}

/** The connection and the server's app a token is minted from, checked. */
async function tokenSource(credentialId: string): Promise<{ connection: GitHubInstallationRow; app: GitHubAppRow }> {
  const connection = await installationFor(credentialId);
  if (!connection) throw new GitHubAppError("The GitHub connection is gone.", 404);
  const app = await getGitHubApp();
  if (!app) {
    throw new GitHubAppError(
      "The server's GitHub App was deleted. A server admin can create it again in Settings → GitHub App.",
      409
    );
  }
  if (connection.suspended) {
    throw new GitHubAppError(
      `The GitHub App's installation on ${connection.accountLogin} is suspended. Unsuspend it on GitHub.`,
      422
    );
  }
  return { connection, app };
}

/**
 * The one place git's tokens are minted: the connection and app are read,
 * the repository is checked against the installation's account, and
 * `createInstallationToken` is called with exactly `repositories` and
 * `permissions`.
 */
async function mintToken(
  credentialId: string,
  repositoryUrl: string | undefined,
  permissions: GitHubPermissions
): Promise<GitAuth> {
  const { connection, app } = await tokenSource(credentialId);

  let repositories: string[] | undefined;
  if (repositoryUrl) {
    const { owner, repo } = gitHubRepository(repositoryUrl);
    if (owner.toLowerCase() !== connection.accountLogin.toLowerCase()) {
      throw new GitHubAppError(
        `${owner}/${repo} belongs to ${owner}, but this connection is for ${connection.accountLogin}. Connect GitHub for ${owner} too.`,
        422
      );
    }
    repositories = [repo];
  }

  // The workflow-files rule narrows push tokens; it is part of the key, not
  // only of the permissions, so a setting change never reuses the old token.
  const withWorkflows =
    permissions.contents === "write" && connection.allowWorkflowChanges;
  const granted: GitHubPermissions = withWorkflows
    ? { ...permissions, workflows: "write" }
    : permissions;

  try {
    const token = await cachedToken(credentialId, app, connection, repositories, granted);
    return { username: TOKEN_USERNAME, token };
  } catch (err) {
    // The connection allows workflow changes, but the installation never
    // approved `workflows`: every push would fail, not only workflow ones.
    if (err instanceof GitHubAppError && err.reason === "permissions" && withWorkflows) {
      const manage = manageUrl({
        id: connection.installationId,
        account: connection.accountLogin,
        accountType: connection.accountType,
      });
      throw new GitHubAppError(
        `"Agents may change workflow files" is on, but the GitHub App's installation on ${connection.accountLogin} hasn't granted the workflows permission. An owner of ${connection.accountLogin} can approve the app's updated permissions at ${manage}, or the connection's owner can turn the setting off in Settings → Git access.`,
        422,
        "permissions"
      );
    }
    throw err;
  }
}

/**
 * A token for exactly these repositories and permissions, from the cache
 * while it has `MIN_TOKEN_LIFE_MS` left, or minted. The key holds both, so
 * a narrower request never reuses a wider token.
 */
async function cachedToken(
  credentialId: string,
  app: GitHubAppRow,
  connection: GitHubInstallationRow,
  repositories: string[] | undefined,
  permissions: Record<string, string>
): Promise<string> {
  const key = `${credentialId}|${app.appId}|${connection.installationId}|${repositories?.join(",") ?? "*"}|${JSON.stringify(permissions)}`;
  const cache = tokenCache();
  const cached = cache.get(key);
  if (cached && cached.expiresAt - Date.now() > MIN_TOKEN_LIFE_MS) return cached.token;

  let minted;
  try {
    minted = await createInstallationToken(keysOf(app), connection.installationId, { repositories, permissions });
  } catch (err) {
    if (err instanceof GitHubAppError && err.status === 404) {
      throw new GitHubAppError(uninstalledMessage(connection.accountLogin), 409);
    }
    throw err;
  }

  cache.delete(key);
  if (cache.size >= TOKEN_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { token: minted.token, expiresAt: minted.expiresAt.getTime() });
  return minted.token;
}

// ---------------------------------------------------------------------------
// Directors' tokens

/** An installation's granted permissions are read from GitHub at most this often. */
const PERMISSIONS_TTL_MS = 5 * 60_000;

type CachedPermissions = { permissions: Record<string, string>; readAt: number };
const globalPermissions = globalThis as unknown as {
  __apexGitHubPermissions?: Map<number, CachedPermissions>;
};
const permissionsCache = () => (globalPermissions.__apexGitHubPermissions ??= new Map());

/**
 * The permissions a connection's installation granted the app: what an
 * owner approved on GitHub, read with the app's key at most every five
 * minutes. Throws `GitHubAppError` or `SecretError`.
 */
export async function installationPermissions(credentialId: string): Promise<Record<string, string>> {
  const { connection, app } = await tokenSource(credentialId);
  const cache = permissionsCache();
  const cached = cache.get(connection.installationId);
  if (cached && Date.now() - cached.readAt < PERMISSIONS_TTL_MS) return cached.permissions;
  const permissions = await getInstallationPermissions(keysOf(app), connection.installationId);
  if (!permissions) throw new GitHubAppError(uninstalledMessage(connection.accountLogin), 409);
  cache.set(connection.installationId, { permissions, readAt: Date.now() });
  return permissions;
}

/**
 * A token for one `github_api` call of a director through one of its user's
 * connections: every permission the installation granted, narrowed by
 * `directorPermissions` (no `workflows` unless the connection allows
 * workflow changes, no `administration` or organization permissions for a
 * plain member), for `repositories` on the installation's account, or all of
 * them when left out. The token never leaves the backend. Throws
 * `GitHubAppError` or `SecretError`.
 */
export async function githubAppDirectorToken(
  credentialId: string,
  scope: { repositories?: string[]; admin: boolean }
): Promise<{ token: string; permissions: Record<string, string> }> {
  const { connection, app } = await tokenSource(credentialId);
  const permissions = directorPermissions(await installationPermissions(credentialId), {
    workflows: connection.allowWorkflowChanges,
    organization: scope.admin,
    admin: scope.admin,
  });
  const repositories = scope.repositories?.length ? [...new Set(scope.repositories)].sort() : undefined;
  const token = await cachedToken(credentialId, app, connection, repositories, permissions);
  return { token, permissions };
}

/** For a connection being deleted: forget its tokens. Nothing is uninstalled. */
export function forgetConnection(credentialId: string): void {
  clearCachedTokens(credentialId);
}
