// Git access and repositories. Repositories belong to a workspace; the
// credentials that reach them — access tokens and GitHub App connections —
// belong to people, in every workspace they are in, and `repository_access`
// records which of a member's credentials reaches which repository. Runs, pull
// requests and merges all go through their person's access.
// Tokens and app keys are encrypted before they reach the database and are
// never returned to a browser. GitHub Apps live in `github-app-store.ts`; this
// file treats them as one more kind of credential.
import { randomUUID } from "node:crypto";

import { and, type AnyColumn, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import {
  DEFAULT_GIT_AUTHOR_EMAIL,
  GIT_AUTHOR_EMAIL_LIMIT,
  GIT_AUTHOR_NAME_LIMIT,
  isBranchName,
  MAX_BRANCH_NAME_CHARS,
  type CreateGitCredentialInput,
  type CreateRepositoryInput,
  type GitAccessRequest,
  type GitAuth,
  type GitAuthor,
  type GitAccessResponse,
  type GitCredential,
  type GitStateReport,
  type HostRepositoryList,
  type Repository,
  type RepositoryInfo,
  type SessionRepository,
  type UpdateGitCredentialInput,
  type UpdateRepositoryInput,
} from "@apex/protocol/git";
import type { GitAssignment } from "@apex/protocol/runner";
import { isManagerSessionKind } from "@apex/protocol/sessions";
// Only the URL helpers: the server has no git binary (see `git-hosts.ts`).
import { parseRepositoryUrl, webLinks } from "@apex/git/url";

import { db, isUniqueViolation, isUuid, type Tx } from "./db/index.ts";
import {
  ciWatches,
  gitCredentials,
  type GitCredentialRow,
  githubInstallations,
  type GitHubInstallationRow,
  repositories,
  repositoryAccess,
  type RepositoryRow,
  sessionRepositories,
  sessions,
  subagents,
  users,
  workspaceMembers,
  workspaceImages,
  workspaces,
} from "./db/schema.ts";
import type { BranchMergeContext } from "./agent-environment.ts";
import {
  canListRepositories,
  HostApiError,
  listHostRepositories,
  listInstallationRepositories,
  readDefaultBranch,
} from "./git-hosts.ts";
import { GitStoreError } from "./git-store-error.ts";
import { GitHubAppError, type GitHubPermissions } from "./github-app.ts";
import {
  githubAppApiAuth,
  githubAppAuth,
  type GitHubAppPurpose,
  forgetConnection,
  getGitHubApp,
  gitHubAppReadable,
  refreshInstallation,
  setAllowWorkflowChanges,
  toInstallationInfo,
} from "./github-app-store.ts";
import { decryptSecret, encryptSecret, SecretError, tokenHint } from "./secrets.ts";

export { GitStoreError };

const DESCRIPTION_LIMIT = 1_000;
const NAME_LIMIT = 80;
const TOKEN_LIMIT = 10_000;
const REPOSITORY_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
/** Hosts checked at once when a credential is tried against repositories. */
const CHECK_CONCURRENCY = 4;
/** At most this many repositories are checked one by one for one credential. */
const MAX_SINGLE_CHECKS = 50;

/** Where people manage their own git access. */
export const GIT_ACCESS_SETTINGS = "Settings → Git access";

/** The API strips NUL characters like the rest of the app. */
const clean = (value: string) => value.replaceAll("\u0000", "");

/**
 * The branch a session works on by default, in every repository:
 * `apex/<first 8 characters of the session id>`.
 */
export const workBranchFor = (sessionId: string) =>
  `apex/${sessionId.replaceAll("-", "").slice(0, 8)}`;

const credentialName = z.string().trim().min(1, "Give the token a name.").max(NAME_LIMIT);
const credentialHost = z.string().trim().min(1, "Enter the host.").max(255);
const credentialUsername = z.string().trim().min(1, "Enter the user name.").max(200);
const token = z.string().trim().min(1, "Enter the token.").max(TOKEN_LIMIT);

const createCredentialSchema = z.object({
  name: credentialName,
  host: credentialHost,
  username: credentialUsername.optional(),
  token,
});

const updateCredentialSchema = z
  .object({
    name: credentialName.optional(),
    username: credentialUsername.optional(),
    token: token.optional(),
    refresh: z.boolean().optional(),
    allowWorkflowChanges: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to change.");

const repositoryName = z.string().trim().min(1).max(NAME_LIMIT);
const description = z.string().max(DESCRIPTION_LIMIT);
/** A branch name, as `git check-ref-format --branch` allows it. */
const branchName = z
  .string()
  .trim()
  .max(MAX_BRANCH_NAME_CHARS)
  .refine(isBranchName, "That isn't a valid git branch name, e.g. main or release/2.0.");

const createRepositorySchema = z.object({
  url: z.string().trim().min(1, "Enter the repository URL.").max(2_000),
  name: repositoryName.optional(),
  description: description.optional(),
  defaultBranch: branchName.optional(),
  credentialId: z.uuid().nullable().optional(),
  deleteBranchAfterMerge: z.boolean().optional(),
  readOnly: z.boolean().optional(),
});

const updateRepositorySchema = z
  .object({
    name: repositoryName.optional(),
    description: description.optional(),
    defaultBranch: branchName.optional(),
    deleteBranchAfterMerge: z.boolean().optional(),
    readOnly: z.boolean().optional(),
    refresh: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change.")
  .refine(
    (v) => !(v.refresh && v.defaultBranch !== undefined),
    "Set a default branch or refresh it from the host, not both."
  );

const setAccessSchema = z.object({ credentialId: z.uuid().optional() }).strict();

function parse<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new GitStoreError("Invalid JSON body", 400);
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    // A repository's credential is each member's own now.
    if ("credentialId" in body && (schema as z.ZodType) === updateRepositorySchema) {
      throw new GitStoreError(
        "A repository has no workspace credential any more: each member connects their own access to it.",
        400
      );
    }
    throw new GitStoreError(z.prettifyError(result.error), 400);
  }
  return result.data;
}

/** Lowercase `host[:port]`, without a scheme or path. */
export function normalizeHost(input: string): string {
  const value = input.trim().toLowerCase().replace(/\/+$/, "");
  if (!value || value.includes("/") || value.includes("://")) {
    throw new GitStoreError("Enter the host only, e.g. github.com.", 400);
  }
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(value)) {
    throw new GitStoreError("Enter a valid host, e.g. github.com.", 400);
  }
  return value;
}

/** The Basic-auth user name to suggest for a host. */
export function defaultUsername(host: string): string {
  if (host === "github.com") return "x-access-token";
  if (host === "gitlab.com") return "oauth2";
  return "git";
}

/** Compare repository URLs the way hosts do: no case, no `.git`, no trailing slash. */
export const sameRepositoryUrl = (url: string) =>
  url.trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");

/** The `owner` of a github.com repository URL, or null for another host or shape. */
function githubOwner(url: string): string | null {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
    return parsed.host === "github.com" && segments.length === 2 ? segments[0] : null;
  } catch {
    return null;
  }
}

/**
 * A repository URL as the server accepts it: HTTPS, and plain HTTP for a host
 * whose operator allows it to the runners' git too (`APEX_GIT_ALLOWED_PROTOCOLS`).
 */
function repositoryUrl(url: string) {
  const allowed = (process.env.APEX_GIT_ALLOWED_PROTOCOLS ?? "").split(",").map((protocol) => protocol.trim().toLowerCase());
  return parseRepositoryUrl(url, allowed.includes("http") ? ["https", "http"] : ["https"]);
}

const hostOf = (url: string): string | null => {
  try {
    return repositoryUrl(url).host;
  } catch {
    return null;
  }
};

/** For a connection: whether the server's GitHub App exists and its key can be read. */
async function appReadable(): Promise<boolean> {
  const app = await getGitHubApp();
  return app !== null && gitHubAppReadable(app);
}

const toCredential = (
  row: GitCredentialRow,
  installation: GitHubInstallationRow | null,
  appIsReadable: boolean,
  repositoryCount: number
): GitCredential => {
  let readable = true;
  if (row.kind === "github-app") {
    readable = installation !== null && appIsReadable;
  } else {
    try {
      decryptSecret(row.tokenCiphertext ?? "", `git_credentials:${row.id}`);
    } catch {
      readable = false;
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    host: row.host,
    username: row.username,
    tokenHint: row.tokenHint,
    githubInstallation: row.kind === "github-app" && installation ? toInstallationInfo(installation) : null,
    readable,
    canListRepositories: canListRepositories(row.host),
    repositories: repositoryCount,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
};

type AccessJoin = { credentialId: string | null; credentialName: string | null; kind: GitCredentialRow["kind"] | null };

const toRepository = (row: RepositoryRow, access: AccessJoin | null): Repository => ({
  id: row.id,
  name: row.name,
  url: row.url,
  description: row.description,
  defaultBranch: row.defaultBranch,
  public: row.public,
  access:
    access?.credentialId && access.credentialName && access.kind
      ? { credentialId: access.credentialId, credentialName: access.credentialName, kind: access.kind }
      : null,
  readOnly: row.readOnly,
  deleteBranchAfterMerge: row.deleteBranchAfterMerge,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

async function assertWorkspace(workspaceId: string) {
  if (!isUuid(workspaceId)) throw new GitStoreError("Workspace not found", 404);
  const [row] = await db()
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!row) throw new GitStoreError("Workspace not found", 404);
}

// ---------------------------------------------------------------------------
// A user's credentials (Settings → Git access)

/** One of the user's credentials with its GitHub installation, as settings shows it. */
async function credentialView(userId: string, credentialId: string): Promise<GitCredential | null> {
  return (await listGitCredentials(userId)).find((credential) => credential.id === credentialId) ?? null;
}

/** The user's access tokens and GitHub connections, without their tokens. */
export async function listGitCredentials(userId: string): Promise<GitCredential[]> {
  if (!isUuid(userId)) return [];
  const rows = await db()
    .select({
      credential: gitCredentials,
      installation: githubInstallations,
      repositories: sql<number>`(select count(*) from ${repositoryAccess} where ${repositoryAccess.credentialId} = ${gitCredentials.id})`,
    })
    .from(gitCredentials)
    .leftJoin(githubInstallations, eq(githubInstallations.credentialId, gitCredentials.id))
    .where(eq(gitCredentials.userId, userId))
    .orderBy(asc(sql`lower(${gitCredentials.name})`));
  const readable = rows.some((r) => r.credential.kind === "github-app") && (await appReadable());
  return rows.map(({ credential, installation, repositories: used }) =>
    toCredential(credential, installation, readable, Number(used))
  );
}

/**
 * Add an access token to the user's git access, then record it as their
 * access to every repository of their workspaces it can read
 * (`connectCredential`).
 */
export async function createGitCredential(
  userId: string,
  body: unknown
): Promise<{ credential: GitCredential; connected: number }> {
  const input = parse(createCredentialSchema, body) as CreateGitCredentialInput;
  const host = normalizeHost(input.host);
  const username = clean(input.username?.trim() || defaultUsername(host));
  const id = randomUUID();
  const plaintext = input.token.trim();
  let encrypted: string;
  try {
    encrypted = encryptSecret(plaintext, `git_credentials:${id}`);
  } catch (err) {
    if (err instanceof SecretError) throw new GitStoreError(err.message, err.status);
    throw err;
  }
  try {
    await db()
      .insert(gitCredentials)
      .values({
        id,
        userId,
        name: clean(input.name.trim()),
        host,
        username,
        tokenCiphertext: encrypted,
        tokenHint: tokenHint(plaintext),
      });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new GitStoreError("You already have a token or connection with that name.", 409);
    }
    throw err;
  }
  const connected = await connectCredential(userId, id);
  const credential = await credentialView(userId, id);
  if (!credential) throw new GitStoreError("Access token not found", 404);
  return { credential, connected };
}

/** One of the user's own credentials; another user's is "not found". */
export async function ownCredential(userId: string, id: string): Promise<GitCredentialRow | null> {
  if (!isUuid(id) || !isUuid(userId)) return null;
  const [row] = await db()
    .select()
    .from(gitCredentials)
    .where(and(eq(gitCredentials.id, id), eq(gitCredentials.userId, userId)));
  return row ?? null;
}

export async function updateGitCredential(
  userId: string,
  credentialId: string,
  body: unknown
): Promise<GitCredential | null> {
  const existing = await ownCredential(userId, credentialId);
  if (!existing) return null;
  const input = parse(updateCredentialSchema, body) as UpdateGitCredentialInput;
  if (existing.kind === "github-app") return updateGitHubAppCredential(userId, existing, input);
  if (input.refresh !== undefined || input.allowWorkflowChanges !== undefined) {
    throw new GitStoreError("Only a GitHub connection has an installation and workflow settings.", 400);
  }
  const username = clean(input.username?.trim() || existing.username);
  const plaintext = input.token?.trim();

  if (plaintext) {
    // Check the replacement against one repository this token reaches, so a
    // typo is caught now rather than at an agent's next push.
    const [repository] = await db()
      .select({ url: repositories.url })
      .from(repositoryAccess)
      .innerJoin(repositories, eq(repositories.id, repositoryAccess.repositoryId))
      .where(eq(repositoryAccess.credentialId, existing.id))
      .limit(1);
    if (repository) {
      await verifyRepository(repository.url, { username, token: plaintext }, { allowEmpty: true });
    }
  }

  const values: Partial<typeof gitCredentials.$inferInsert> = {
    username,
    updatedAt: new Date(),
  };
  if (input.name !== undefined) values.name = clean(input.name.trim());
  if (plaintext) {
    try {
      values.tokenCiphertext = encryptSecret(plaintext, `git_credentials:${existing.id}`);
    } catch (err) {
      if (err instanceof SecretError) throw new GitStoreError(err.message, err.status);
      throw err;
    }
    values.tokenHint = tokenHint(plaintext);
  }

  try {
    const [row] = await db()
      .update(gitCredentials)
      .set(values)
      .where(and(eq(gitCredentials.id, existing.id), eq(gitCredentials.userId, userId)))
      .returning({ id: gitCredentials.id });
    if (!row) return null;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new GitStoreError("You already have a token or connection with that name.", 409);
    }
    throw err;
  }
  // A new token may reach repositories the old one couldn't.
  if (plaintext) await connectCredential(userId, existing.id);
  return credentialView(userId, existing.id);
}

/** A GitHub connection's name, workflow setting, or a fresh read of its installation. */
async function updateGitHubAppCredential(
  userId: string,
  existing: GitCredentialRow,
  input: UpdateGitCredentialInput
): Promise<GitCredential | null> {
  if (input.username !== undefined || input.token !== undefined) {
    throw new GitStoreError("A GitHub connection has no user name or token to change.", 400);
  }
  if (input.allowWorkflowChanges !== undefined) {
    await setAllowWorkflowChanges(existing.id, input.allowWorkflowChanges);
  }
  if (input.refresh) {
    try {
      await refreshInstallation(existing.id);
    } catch (err) {
      if (err instanceof GitHubAppError || err instanceof SecretError) {
        throw new GitStoreError(err.message, err.status);
      }
      throw err;
    }
  }
  try {
    const [row] = await db()
      .update(gitCredentials)
      .set({
        updatedAt: new Date(),
        ...(input.name !== undefined && { name: clean(input.name.trim()) }),
      })
      .where(and(eq(gitCredentials.id, existing.id), eq(gitCredentials.userId, userId)))
      .returning({ id: gitCredentials.id });
    if (!row) return null;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new GitStoreError("You already have a token or connection with that name.", 409);
    }
    throw err;
  }
  // The installation may cover more repositories than before.
  if (input.refresh) await connectCredential(userId, existing.id);
  return credentialView(userId, existing.id);
}

/**
 * Delete one of the user's credentials, and with it their access to the
 * repositories it reached. A GitHub connection leaves the app installed:
 * other people, or the account itself, may still use the installation.
 */
export async function deleteGitCredential(userId: string, credentialId: string): Promise<boolean> {
  const existing = await ownCredential(userId, credentialId);
  if (!existing) return false;
  if (existing.kind === "github-app") forgetConnection(existing.id);
  const rows = await db()
    .delete(gitCredentials)
    .where(and(eq(gitCredentials.id, credentialId), eq(gitCredentials.userId, userId)))
    .returning({ id: gitCredentials.id });
  return rows.length > 0;
}

/**
 * The repositories one of the user's credentials can see on its host, for
 * the add-repository picker. Null when it isn't theirs.
 */
export async function listCredentialRepositories(
  userId: string,
  credentialId: string,
  signal?: AbortSignal
): Promise<HostRepositoryList | null> {
  const row = await ownCredential(userId, credentialId);
  if (!row) return null;
  if (!canListRepositories(row.host)) {
    throw new GitStoreError(`ApexBuild can't list repositories on ${row.host}. Add them by URL.`, 400);
  }
  const auth = await settingsAuth(row, "list");
  try {
    return row.kind === "github-app"
      ? await listInstallationRepositories(auth.token, { signal })
      : await listHostRepositories(row.host, auth.token, { signal });
  } catch (err) {
    if (err instanceof HostApiError) throw new GitStoreError(err.message, err.status);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The commit author (Settings → Git access)

const authorSchema = z
  .object({
    name: z
      .string("Commit author name must be text")
      .max(GIT_AUTHOR_NAME_LIMIT, `Commit author name must be at most ${GIT_AUTHOR_NAME_LIMIT} characters`),
    email: z
      .string("Commit author email must be text")
      .max(GIT_AUTHOR_EMAIL_LIMIT, `Commit author email must be at most ${GIT_AUTHOR_EMAIL_LIMIT} characters`),
  })
  .partial()
  .strict();

export async function getGitAuthor(userId: string): Promise<GitAuthor> {
  const [row] = isUuid(userId)
    ? await db()
        .select({ name: users.gitAuthorName, email: users.gitAuthorEmail })
        .from(users)
        .where(eq(users.id, userId))
    : [];
  return row ?? { name: "", email: "" };
}

/**
 * Set the user's commit author; fields left out keep their values. The name
 * can't hold `<`, `>` or line breaks (git would refuse it); the email must
 * look like one address. Empty clears either.
 */
export async function setGitAuthor(userId: string, body: unknown): Promise<GitAuthor> {
  const input = parse(authorSchema, body);
  const values: Partial<typeof users.$inferInsert> = {};
  if (input.name !== undefined) {
    // git would drop `<` and `>` from a name, and control characters break the ident line.
    const name = input.name.replace(/\s+/g, " ").trim();
    if (/[<>\p{Cc}]/u.test(name)) throw new GitStoreError("Commit author name can't contain < or >", 400);
    values.gitAuthorName = name;
  }
  if (input.email !== undefined) {
    // Not checked for deliverability; git only needs one address without spaces or brackets.
    const email = input.email.trim();
    if (email && !/^[^\s<>@\p{Cc}]+@[^\s<>@\p{Cc}]+$/u.test(email)) {
      throw new GitStoreError("Commit author email must be an email address, like agents@example.com", 400);
    }
    values.gitAuthorEmail = email;
  }
  if (Object.keys(values).length) {
    await db().update(users).set(values).where(eq(users.id, userId));
  }
  return getGitAuthor(userId);
}

// ---------------------------------------------------------------------------
// Reaching a repository

/**
 * A token to send to a host for one operation: a stored token, decrypted, or
 * one a GitHub App mints for the repository and access the operation needs.
 * Throws `SecretError` or `GitHubAppError`.
 */
async function credentialAuth(row: GitCredentialRow, purpose: GitHubAppPurpose): Promise<GitAuth> {
  if (row.kind === "github-app") return githubAppAuth(row.id, purpose);
  const token = decryptSecret(row.tokenCiphertext ?? "", `git_credentials:${row.id}`);
  return { username: row.username, token };
}

/** `credentialAuth` for the settings API: its errors become `GitStoreError`s. */
async function settingsAuth(row: GitCredentialRow, purpose: GitHubAppPurpose): Promise<GitAuth> {
  try {
    return await credentialAuth(row, purpose);
  } catch (err) {
    if (err instanceof SecretError || err instanceof GitHubAppError) {
      throw new GitStoreError(err.message, err.status);
    }
    throw err;
  }
}

/**
 * The credential a user reaches a repository with (`repository_access`), or
 * null. A session without a person (null) has none.
 */
async function accessCredential(
  q: Tx | ReturnType<typeof db>,
  userId: string | null,
  repositoryId: string
): Promise<GitCredentialRow | null> {
  if (!userId) return null;
  const [row] = await q
    .select({ credential: gitCredentials })
    .from(repositoryAccess)
    .innerJoin(
      gitCredentials,
      and(eq(gitCredentials.id, repositoryAccess.credentialId), eq(gitCredentials.userId, repositoryAccess.userId))
    )
    .where(and(eq(repositoryAccess.repositoryId, repositoryId), eq(repositoryAccess.userId, userId)));
  return row?.credential ?? null;
}

/** Record that the credential was just used, like a git operation does. */
export async function touchRepositoryAccess(
  q: Tx | ReturnType<typeof db>,
  userId: string | null,
  repositoryId: string
): Promise<void> {
  if (!userId) return;
  await q
    .update(gitCredentials)
    .set({ lastUsedAt: new Date() })
    .where(
      inArray(
        gitCredentials.id,
        q
          .select({ id: repositoryAccess.credentialId })
          .from(repositoryAccess)
          .where(and(eq(repositoryAccess.repositoryId, repositoryId), eq(repositoryAccess.userId, userId)))
      )
    );
}

/** Why a person can't reach a repository, for a settings or API answer. */
const noAccessMessage = (name: string) =>
  `You have no git access to ${name}. Add a token or connect GitHub in ${GIT_ACCESS_SETTINGS}, then connect it from Workspace → Repositories.`;

/**
 * Credentials to read a repository with on a person's behalf: their access,
 * or none for a public repository they have no access of their own to.
 * Throws a 403 `GitStoreError` when they can't reach it at all.
 */
async function readAuthFor(userId: string | null, row: RepositoryRow): Promise<GitAuth | null> {
  const credential = await accessCredential(db(), userId, row.id);
  if (credential) return settingsAuth(credential, { repositoryUrl: row.url, access: "read" });
  if (row.public) return null;
  throw new GitStoreError(noAccessMessage(row.name), 403);
}

/** Whether a person may read a repository: with access of their own, or because it is public. */
export async function canReadRepository(userId: string, row: RepositoryRow): Promise<boolean> {
  return row.public || !!(await accessCredential(db(), userId, row.id));
}

/**
 * The workspace's repository `name`, which the person must be able to read
 * right now: their credential is opened too. Throws a `GitStoreError` for them.
 */
export async function readableRepository(workspaceId: string, userId: string, name: string): Promise<RepositoryRow> {
  const [row] = await db()
    .select()
    .from(repositories)
    .where(and(eq(repositories.workspaceId, workspaceId), eq(repositories.name, name)));
  if (!row) throw new GitStoreError(`There's no repository named "${name}" in this workspace.`, 400);
  await readAuthFor(userId, row);
  return row;
}

/**
 * A token for the GitHub API on one repository, from the person's own access:
 * a stored token as it is, or one the GitHub App mints with exactly
 * `permissions`. Throws `GitStoreError` when they have
 * no access, or `SecretError` / `GitHubAppError`.
 */
export async function repositoryApiToken(
  userId: string | null,
  repository: Pick<RepositoryRow, "id" | "name" | "url">,
  permissions: GitHubPermissions
): Promise<string> {
  const credential = await accessCredential(db(), userId, repository.id);
  if (!credential) {
    throw new GitStoreError(
      userId
        ? `The session's person has no git access of their own to ${repository.name}, so ApexBuild can't reach GitHub for it. They can connect it in Workspace → Repositories, with a token or GitHub connection from ${GIT_ACCESS_SETTINGS}.`
        : `The session belongs to nobody any more, so ApexBuild has no git access to reach GitHub for ${repository.name} with.`,
      409
    );
  }
  if (credential.kind === "github-app") {
    return (await githubAppApiAuth(credential.id, repository.url, permissions)).token;
  }
  return decryptSecret(credential.tokenCiphertext ?? "", `git_credentials:${credential.id}`);
}

/**
 * The person's own access token for a repository, or null when they reach it
 * another way (a GitHub App connection) or not at all. For `github_api`:
 * nothing narrows this token to the repository or to a permission, so the
 * caller checks each call it makes with it. Throws `SecretError`.
 */
export async function ownAccessToken(
  userId: string,
  repositoryId: string
): Promise<{ credentialId: string; token: string } | null> {
  const credential = await accessCredential(db(), userId, repositoryId);
  if (credential?.kind !== "token") return null;
  return {
    credentialId: credential.id,
    token: decryptSecret(credential.tokenCiphertext ?? "", `git_credentials:${credential.id}`),
  };
}

/**
 * Read a repository's default branch over HTTP (`readDefaultBranch`: GitHub's
 * API on github.com, git's smart HTTP elsewhere). The backend uses this to
 * check a URL and token before saving either; it has no git binary.
 *
 * `allowEmpty`: a host that names no branch (an empty repository, or one
 * whose HEAD it doesn't advertise) gives `null` instead of an error. For a
 * caller that stores a branch of its own.
 */
export async function verifyRepository(
  url: string,
  credential: { username: string; token: string } | null,
  options: { allowEmpty?: boolean } = {}
): Promise<{ defaultBranch: string | null }> {
  let parsed;
  try {
    parsed = repositoryUrl(url);
  } catch (err) {
    throw new GitStoreError(err instanceof Error ? err.message : String(err), 400);
  }
  try {
    return { defaultBranch: await readDefaultBranch(parsed.url, credential) };
  } catch (err) {
    if (options.allowEmpty && err instanceof HostApiError && err.code === "empty") {
      return { defaultBranch: null };
    }
    if (err instanceof HostApiError) {
      throw new GitStoreError(`Couldn't read the repository: ${err.message}`, err.status);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Recording people's access to repositories

/**
 * The user's credentials that could reach a repository, best first: a GitHub
 * connection for the URL's account, then their tokens for its host. A
 * connection for another account never can (`mintToken` refuses it).
 */
async function candidateCredentials(
  userId: string,
  url: string
): Promise<GitCredentialRow[]> {
  const host = hostOf(url);
  if (!host) return [];
  const rows = await db()
    .select({ credential: gitCredentials, account: githubInstallations.accountLogin })
    .from(gitCredentials)
    .leftJoin(githubInstallations, eq(githubInstallations.credentialId, gitCredentials.id))
    .where(and(eq(gitCredentials.userId, userId), eq(gitCredentials.host, host)))
    .orderBy(asc(gitCredentials.createdAt));
  const owner = githubOwner(url)?.toLowerCase();
  const apps = rows.filter(
    (r) => r.credential.kind === "github-app" && owner && r.account?.toLowerCase() === owner
  );
  const tokens = rows.filter((r) => r.credential.kind === "token");
  return [...apps, ...tokens].map((r) => r.credential);
}

/** Whether a credential can read a repository: the host answers its default branch. */
async function canRead(credential: GitCredentialRow, url: string): Promise<boolean> {
  try {
    const auth = await credentialAuth(credential, { repositoryUrl: url, access: "read" });
    await verifyRepository(url, auth, { allowEmpty: true });
    return true;
  } catch {
    return false;
  }
}

async function recordAccess(rows: { repositoryId: string; userId: string; credentialId: string }[]) {
  if (!rows.length) return;
  await db().insert(repositoryAccess).values(rows).onConflictDoNothing();
}

/** Run `work` over `items`, `CHECK_CONCURRENCY` at a time. */
async function inBatches<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(CHECK_CONCURRENCY, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  });
  await Promise.all(lanes);
}

/**
 * Record one of the user's credentials as their access to every repository
 * of their workspaces it can read and that they have no access to yet. On
 * github.com one listing answers for all of them; elsewhere each repository
 * is read once. Returns how many were connected. Problems with the host only
 * mean fewer are connected; they are logged, never thrown.
 */
export async function connectCredential(userId: string, credentialId: string): Promise<number> {
  const credential = await ownCredential(userId, credentialId);
  if (!credential) return 0;
  const [installation] =
    credential.kind === "github-app"
      ? await db().select().from(githubInstallations).where(eq(githubInstallations.credentialId, credential.id))
      : [];
  if (credential.kind === "github-app" && !installation) return 0;

  const rows = await db()
    .select({ id: repositories.id, url: repositories.url })
    .from(repositories)
    .innerJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, repositories.workspaceId), eq(workspaceMembers.userId, userId))
    )
    .leftJoin(
      repositoryAccess,
      and(eq(repositoryAccess.repositoryId, repositories.id), eq(repositoryAccess.userId, userId))
    )
    .where(sql`${repositoryAccess.repositoryId} is null`);
  let pending = rows.filter((row) => hostOf(row.url) === credential.host);
  if (installation) {
    const account = installation.accountLogin.toLowerCase();
    pending = pending.filter((row) => githubOwner(row.url)?.toLowerCase() === account);
  }
  if (!pending.length) return 0;

  const connected: string[] = [];
  try {
    if (canListRepositories(credential.host)) {
      const auth = await credentialAuth(credential, "list");
      const listed =
        credential.kind === "github-app"
          ? await listInstallationRepositories(auth.token)
          : await listHostRepositories(credential.host, auth.token);
      const visible = new Set(listed.repositories.map((r) => sameRepositoryUrl(r.url)));
      for (const row of pending) if (visible.has(sameRepositoryUrl(row.url))) connected.push(row.id);
      // A complete listing is the answer; a truncated one leaves the rest to check one by one.
      pending = listed.truncated ? pending.filter((row) => !connected.includes(row.id)) : [];
    }
  } catch (err) {
    console.warn(
      `[git-access] couldn't list what credential ${credential.id} can see: ${err instanceof Error ? err.message : String(err)}`
    );
    // A GitHub connection that can't list can't mint a token either.
    if (credential.kind === "github-app") pending = [];
  }
  await inBatches(pending.slice(0, MAX_SINGLE_CHECKS), async (row) => {
    if (await canRead(credential, row.url)) connected.push(row.id);
  });
  await recordAccess(connected.map((repositoryId) => ({ repositoryId, userId, credentialId: credential.id })));
  return connected.length;
}

/**
 * After a repository is added: record the access of every other member whose
 * own credentials can read it, so nobody has to connect each new repository
 * by hand. Runs after the response; problems are logged.
 */
async function connectMembers(repository: RepositoryRow, except: string): Promise<void> {
  const members = await db()
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, repository.workspaceId), ne(workspaceMembers.userId, except)));
  const found: { repositoryId: string; userId: string; credentialId: string }[] = [];
  await inBatches(members.slice(0, MAX_SINGLE_CHECKS), async ({ userId }) => {
    for (const credential of await candidateCredentials(userId, repository.url)) {
      if (await canRead(credential, repository.url)) {
        found.push({ repositoryId: repository.id, userId, credentialId: credential.id });
        return;
      }
    }
  });
  await recordAccess(found);
}

/**
 * `PUT /api/workspaces/:ws/repositories/:id/access`: record the caller's own
 * access to a repository: the credential they name, or the first of theirs
 * for its host that can read it. The host is asked first, so a credential
 * that can't read it is refused (422).
 */
export async function setRepositoryAccess(
  workspaceId: string,
  userId: string,
  repositoryId: string,
  body: unknown
): Promise<Repository | null> {
  const input = parse(setAccessSchema, body ?? {});
  const repository = await repositoryInWorkspace(workspaceId, repositoryId);
  if (!repository) return null;
  const host = hostOf(repository.url);

  let chosen: GitCredentialRow | null = null;
  if (input.credentialId) {
    const credential = await ownCredential(userId, input.credentialId);
    if (!credential) throw new GitStoreError("That token or connection isn't one of yours.", 404);
    if (credential.host !== host) {
      throw new GitStoreError(`${credential.name} is for ${credential.host}, not ${host}.`, 400);
    }
    const auth = await settingsAuth(credential, { repositoryUrl: repository.url, access: "read" });
    await verifyRepository(repository.url, auth, { allowEmpty: true });
    chosen = credential;
  } else {
    const candidates = await candidateCredentials(userId, repository.url);
    for (const credential of candidates) {
      if (await canRead(credential, repository.url)) {
        chosen = credential;
        break;
      }
    }
    if (!chosen) {
      throw new GitStoreError(
        candidates.length
          ? `None of your tokens or GitHub connections for ${host} can read ${repository.name}. Grant one access to it on the host, or add another in ${GIT_ACCESS_SETTINGS}.`
          : `You have no token or GitHub connection for ${host}. Add one in ${GIT_ACCESS_SETTINGS}.`,
        422
      );
    }
  }
  await db()
    .insert(repositoryAccess)
    .values({ repositoryId: repository.id, userId, credentialId: chosen.id })
    .onConflictDoUpdate({
      target: [repositoryAccess.repositoryId, repositoryAccess.userId],
      set: { credentialId: chosen.id, updatedAt: new Date() },
    });
  return repositoryView(workspaceId, userId, repository.id);
}

/** Forget the caller's access to a repository. Their runs can't reach it afterwards (unless it is public). */
export async function removeRepositoryAccess(
  workspaceId: string,
  userId: string,
  repositoryId: string
): Promise<Repository | null> {
  const repository = await repositoryInWorkspace(workspaceId, repositoryId);
  if (!repository) return null;
  await db()
    .delete(repositoryAccess)
    .where(and(eq(repositoryAccess.repositoryId, repository.id), eq(repositoryAccess.userId, userId)));
  return repositoryView(workspaceId, userId, repository.id);
}

// ---------------------------------------------------------------------------
// The workspace's repositories (Workspace → Repositories)

function repositoriesWithAccess(workspaceId: string, userId: string) {
  return db()
    .select({
      repository: repositories,
      credentialId: gitCredentials.id,
      credentialName: gitCredentials.name,
      kind: gitCredentials.kind,
    })
    .from(repositories)
    .leftJoin(
      repositoryAccess,
      and(eq(repositoryAccess.repositoryId, repositories.id), eq(repositoryAccess.userId, userId))
    )
    .leftJoin(
      gitCredentials,
      and(eq(gitCredentials.id, repositoryAccess.credentialId), eq(gitCredentials.userId, userId))
    )
    .where(eq(repositories.workspaceId, workspaceId))
    .orderBy(asc(repositories.name));
}

/** The workspace's repositories, each with the caller's own access to it. */
export async function listRepositories(workspaceId: string, userId: string): Promise<Repository[]> {
  await assertWorkspace(workspaceId);
  return (await repositoriesWithAccess(workspaceId, userId)).map((row) => toRepository(row.repository, row));
}

async function repositoryView(workspaceId: string, userId: string, repositoryId: string): Promise<Repository | null> {
  return (await listRepositories(workspaceId, userId)).find((r) => r.id === repositoryId) ?? null;
}

/**
 * The credential a new repository is added with: the one the caller names
 * (theirs, for the URL's host), or their best candidate for it. Null: a
 * public repository.
 */
async function resolveCredential(
  userId: string,
  url: string,
  host: string,
  requested: string | null | undefined
): Promise<GitCredentialRow | null> {
  if (requested === null) return null;
  if (requested !== undefined) {
    const row = await ownCredential(userId, requested);
    if (!row) throw new GitStoreError("That token or connection isn't one of yours.", 404);
    if (row.host !== host) {
      throw new GitStoreError(`${row.name} is for ${row.host}, not ${host}.`, 400);
    }
    return row;
  }
  const candidates = await candidateCredentials(userId, url);
  const apps = candidates.filter((c) => c.kind === "github-app");
  if (apps.length) return apps[0];
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * Add a repository to the workspace (admins). It is checked with the
 * caller's own credential, which becomes their access to it; without one it
 * is a public repository, checked without a credential. Other members whose
 * credentials can read it get access in the background.
 */
export async function createRepository(
  workspaceId: string,
  userId: string,
  body: unknown
): Promise<Repository> {
  await assertWorkspace(workspaceId);
  const input = parse(createRepositorySchema, body) as CreateRepositoryInput;
  let parsed;
  try {
    parsed = repositoryUrl(input.url);
  } catch (err) {
    throw new GitStoreError(err instanceof Error ? err.message : String(err), 400);
  }
  const name = (input.name?.trim() || parsed.suggestedName).toLowerCase();
  if (!REPOSITORY_NAME.test(name)) {
    throw new GitStoreError(
      "A repository name uses lowercase letters, digits, dots, dashes and underscores, and starts with a letter or digit.",
      400
    );
  }
  const credential = await resolveCredential(userId, parsed.url, parsed.host, input.credentialId);
  const auth = credential
    ? await settingsAuth(credential, { repositoryUrl: parsed.url, access: "read" })
    : null;
  // Check the URL and the token either way; a branch given here wins over the
  // one the host names, and covers a host that names none (an empty repository).
  const verified = await verifyRepository(parsed.url, auth, {
    allowEmpty: input.defaultBranch !== undefined,
  });
  const defaultBranch = input.defaultBranch ?? verified.defaultBranch;
  if (!defaultBranch) {
    throw new GitStoreError(
      "ApexBuild couldn't read the repository's default branch. Set one here, or on the host.",
      422
    );
  }

  let row: RepositoryRow;
  try {
    row = await db().transaction(async (tx) => {
      const [inserted] = await tx
        .insert(repositories)
        .values({
          workspaceId,
          name,
          url: parsed.url,
          description: clean(input.description?.trim() ?? ""),
          defaultBranch,
          public: credential === null,
          readOnly: input.readOnly ?? false,
          deleteBranchAfterMerge: input.deleteBranchAfterMerge ?? false,
        })
        .returning();
      if (credential) {
        await tx
          .insert(repositoryAccess)
          .values({ repositoryId: inserted.id, userId, credentialId: credential.id });
      }
      return inserted;
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new GitStoreError("A repository with that name or URL already exists.", 409);
    }
    throw err;
  }
  void connectMembers(row, userId).catch((err: unknown) => {
    console.warn(
      `[git-access] couldn't connect members to ${row.name}: ${err instanceof Error ? err.message : String(err)}`
    );
  });
  const repository = await repositoryView(workspaceId, userId, row.id);
  return repository ?? toRepository(row, null);
}

async function repositoryInWorkspace(workspaceId: string, repositoryId: string) {
  if (!isUuid(repositoryId) || !isUuid(workspaceId)) return null;
  const [row] = await db()
    .select()
    .from(repositories)
    .where(and(eq(repositories.id, repositoryId), eq(repositories.workspaceId, workspaceId)));
  return row ?? null;
}

export async function updateRepository(
  workspaceId: string,
  userId: string,
  repositoryId: string,
  body: unknown
): Promise<Repository | null> {
  const existing = await repositoryInWorkspace(workspaceId, repositoryId);
  if (!existing) return null;
  const input = parse(updateRepositorySchema, body) as UpdateRepositoryInput;
  const values: Partial<typeof repositories.$inferInsert> = { updatedAt: new Date() };

  if (input.name !== undefined) {
    const name = input.name.trim().toLowerCase();
    if (!REPOSITORY_NAME.test(name)) {
      throw new GitStoreError(
        "A repository name uses lowercase letters, digits, dots, dashes and underscores, and starts with a letter or digit.",
        400
      );
    }
    values.name = name;
  }
  if (input.description !== undefined) values.description = clean(input.description.trim());
  if (input.defaultBranch !== undefined) values.defaultBranch = input.defaultBranch;
  if (input.deleteBranchAfterMerge !== undefined) {
    values.deleteBranchAfterMerge = input.deleteBranchAfterMerge;
  }
  if (input.readOnly !== undefined) values.readOnly = input.readOnly;

  if (input.refresh) {
    // Read with the caller's own access: an admin without any to a private
    // repository can't refresh it.
    const auth = await readAuthFor(userId, existing);
    const { defaultBranch } = await verifyRepository(existing.url, auth);
    // `verifyRepository` throws for a host that names no branch, unless asked not to.
    if (!defaultBranch) {
      throw new GitStoreError("The repository has no default branch to read. It may be empty.", 422);
    }
    values.defaultBranch = defaultBranch;
  }

  try {
    const [row] = await db()
      .update(repositories)
      .set(values)
      .where(
        and(eq(repositories.id, existing.id), eq(repositories.workspaceId, workspaceId))
      )
      .returning({ id: repositories.id });
    return row ? repositoryView(workspaceId, userId, row.id) : null;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new GitStoreError("A repository with that name or URL already exists.", 409);
    }
    throw err;
  }
}

/** Refuses the repository whose Dockerfile makes the workspace's image. */
export async function deleteRepository(
  workspaceId: string,
  repositoryId: string
): Promise<boolean> {
  if (!isUuid(repositoryId)) return false;
  return db().transaction(async (tx) => {
    const [image] = await tx
      .select({ workspaceId: workspaceImages.workspaceId })
      .from(workspaceImages)
      .where(and(eq(workspaceImages.repositoryId, repositoryId), eq(workspaceImages.workspaceId, workspaceId)));
    // Not turned into the default image by itself: agents may need what theirs has.
    if (image) {
      throw new GitStoreError(
        "The workspace's image is built from this repository. Choose another image in Workspace → Image first.",
        409
      );
    }
    const rows = await tx
      .delete(repositories)
      .where(
        and(eq(repositories.id, repositoryId), eq(repositories.workspaceId, workspaceId))
      )
      .returning({ id: repositories.id });
    return rows.length > 0;
  });
}

// ---------------------------------------------------------------------------
// What runs see and use

/**
 * The workspace's repositories a person can reach, with the credential they
 * reach each with: their own access, or null for a public repository they
 * have none to. Repositories they can't reach aren't listed: their runs
 * don't see them.
 */
export async function reachableRepositories(
  q: Tx | ReturnType<typeof db>,
  workspaceId: string,
  userId: string | null
): Promise<{ repository: RepositoryRow; credentialId: string | null }[]> {
  const rows = await q
    .select({ repository: repositories, credentialId: gitCredentials.id })
    .from(repositories)
    .leftJoin(
      repositoryAccess,
      and(
        eq(repositoryAccess.repositoryId, repositories.id),
        userId ? eq(repositoryAccess.userId, userId) : sql`false`
      )
    )
    .leftJoin(
      gitCredentials,
      and(eq(gitCredentials.id, repositoryAccess.credentialId), eq(gitCredentials.userId, repositoryAccess.userId))
    )
    .where(eq(repositories.workspaceId, workspaceId))
    .orderBy(asc(repositories.name));
  return rows.filter((row) => row.credentialId !== null || row.repository.public);
}

/** The person a session's runs act for. */
async function sessionUser(q: Tx | ReturnType<typeof db>, sessionId: string) {
  const [row] = await q
    .select({ workspaceId: sessions.workspaceId, userId: sessions.userId })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return row ?? null;
}

/** What the agent's repository tools and environment see: the repositories its person can reach. */
export async function listRepositoryInfo(
  workspaceId: string,
  sessionId: string,
  query?: string
): Promise<RepositoryInfo[]> {
  const session = await sessionUser(db(), sessionId);
  const rows = await reachableRepositories(db(), workspaceId, session?.userId ?? null);
  const branches = new Map(
    (
      await db()
        .select({ repositoryId: sessionRepositories.repositoryId, branch: sessionRepositories.branch })
        .from(sessionRepositories)
        .where(eq(sessionRepositories.sessionId, sessionId))
    ).map((row) => [row.repositoryId, row.branch])
  );

  const needle = query?.trim().toLowerCase();
  return rows
    .filter(
      ({ repository }) =>
        !needle ||
        repository.name.toLowerCase().includes(needle) ||
        repository.description.toLowerCase().includes(needle)
    )
    .map(({ repository, credentialId }) => ({
      name: repository.name,
      description: repository.description,
      url: repository.url,
      defaultBranch: repository.defaultBranch,
      canPush: credentialId !== null && !repository.readOnly,
      readOnly: repository.readOnly,
      sessionBranch: branches.get(repository.id) ?? null,
    }));
}

/** The repositories and branches a session works on, for its snapshot header. */
export async function sessionRepositoriesFor(
  tx: Tx,
  sessionId: string,
  workspaceId: string
): Promise<SessionRepository[]> {
  const claimer = alias(sessions, "merge_claimer");
  const rows = await tx
    .select({
      id: repositories.id,
      name: repositories.name,
      url: repositories.url,
      defaultBranch: repositories.defaultBranch,
      readOnly: repositories.readOnly,
      branch: sessionRepositories.branch,
      baseBranch: sessionRepositories.baseBranch,
      pushedSha: sessionRepositories.pushedSha,
      pullRequestNumber: sessionRepositories.pullRequestNumber,
      pullRequestUrl: sessionRepositories.pullRequestUrl,
      pullRequestTitle: sessionRepositories.pullRequestTitle,
      pullRequestState: sessionRepositories.pullRequestState,
      pullRequestMergeable: sessionRepositories.pullRequestMergeable,
      conflictSubagentId: sessionRepositories.conflictSubagentId,
      autoMergeState: sessionRepositories.autoMergeState,
      autoMergeInto: sessionRepositories.autoMergeInto,
      autoMergeSha: sessionRepositories.autoMergeSha,
      autoMergeError: sessionRepositories.autoMergeError,
      autoMergeAttempts: sessionRepositories.autoMergeAttempts,
      autoMergeAt: sessionRepositories.autoMergeAt,
      claimSessionId: sessionRepositories.mergeClaimSessionId,
      claimAgent: sessionRepositories.mergeClaimAgent,
      claimAt: sessionRepositories.mergeClaimAt,
      mergeNote: sessionRepositories.mergeNote,
      claimSessionTitle: claimer.title,
      updatedAt: sessionRepositories.updatedAt,
      ciState: ciWatches.state,
      ciRuns: ciWatches.runs,
      ciError: ciWatches.error,
    })
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .leftJoin(claimer, eq(claimer.id, sessionRepositories.mergeClaimSessionId))
    // Only a watch of the commit pushed last says anything.
    .leftJoin(
      ciWatches,
      and(
        eq(ciWatches.sessionId, sessionRepositories.sessionId),
        eq(ciWatches.repositoryId, sessionRepositories.repositoryId),
        eq(ciWatches.sha, sessionRepositories.pushedSha)
      )
    )
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(repositories.workspaceId, workspaceId)
      )
    )
    .orderBy(asc(repositories.name));
  return rows.map((row) => {
    const links = webLinks(row.url, row.branch, row.defaultBranch);
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      branch: row.branch,
      baseBranch: row.baseBranch,
      defaultBranch: row.defaultBranch,
      readOnly: row.readOnly,
      pushedSha: row.pushedSha,
      branchUrl: links?.branch ?? null,
      compareUrl: links?.compare ?? null,
      pullRequest:
        row.pullRequestNumber && row.pullRequestUrl
          ? {
              number: row.pullRequestNumber,
              url: row.pullRequestUrl,
              title: row.pullRequestTitle ?? "",
              state: row.pullRequestState ?? "open",
              mergeable: row.pullRequestMergeable,
              conflictSubagentId: row.conflictSubagentId,
            }
          : null,
      autoMerge: row.autoMergeState
        ? {
            state: row.autoMergeState,
            into: row.autoMergeInto ?? row.defaultBranch,
            sha: row.autoMergeSha,
            error: row.autoMergeError,
            at: (row.autoMergeAt ?? row.updatedAt).toISOString(),
            attempts: row.autoMergeAttempts,
            conflictSubagentId: row.conflictSubagentId,
            claim:
              row.claimSessionId && row.claimAt
                ? {
                    sessionId: row.claimSessionId,
                    session: row.claimSessionTitle ?? "",
                    agent: row.claimAgent ?? "ApexBuild",
                    since: row.claimAt.toISOString(),
                    note: row.mergeNote,
                  }
                : null,
          }
        : null,
      ci:
        row.ciState && row.pushedSha
          ? {
              state: row.ciState,
              sha: row.pushedSha,
              runs: (row.ciRuns ?? []).map(({ name, status, url }) => ({ name, status, url })),
              error: row.ciError,
            }
          : null,
    };
  });
}

/** One of the session's repositories, as its snapshot header shows it; null when it has none. */
export async function sessionRepositoryFor(
  tx: Tx,
  sessionId: string,
  workspaceId: string,
  repositoryId?: string
): Promise<SessionRepository | null> {
  const all = await sessionRepositoriesFor(tx, sessionId, workspaceId);
  return (repositoryId ? all.find((r) => r.id === repositoryId) : all.at(0)) ?? null;
}


/**
 * The git part of a run's assignment: the branch its session works on, the
 * commit identity of the session's person, and the repositories to restore.
 * Loaded when the runner fetches the assignment, because all three can change
 * between queueing and claiming. Only the repositories the session's person
 * can reach are listed and restored: a run
 * never sees the others. Null when there are none. `merges` says where the
 * run's branches go when it finishes, for the environment text.
 */
export async function loadGitAssignment(
  tx: Tx,
  run: { sessionId: string; assignment: { agent: { name: string } } }
): Promise<{
  git: GitAssignment | null;
  repositories: RepositoryInfo[];
  merges: BranchMergeContext | null;
}> {
  const [session] = await tx
    .select({
      workspaceId: sessions.workspaceId,
      userId: sessions.userId,
      kind: sessions.kind,
      parentSessionId: sessions.parentSessionId,
      autoMerge: workspaces.autoMerge,
      waitForCi: workspaces.waitForCi,
      authorName: users.gitAuthorName,
      authorEmail: users.gitAuthorEmail,
    })
    .from(sessions)
    .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .leftJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.id, run.sessionId));
  if (!session || !session.workspaceId) return { git: null, repositories: [], merges: null };

  const rows = await reachableRepositories(tx, session.workspaceId, session.userId);
  if (!rows.length) return { git: null, repositories: [], merges: null };
  const reachable = new Set(rows.map((row) => row.repository.id));

  const restoreRows = (
    await tx
      .select({
        id: repositories.id,
        repository: repositories.name,
        branch: sessionRepositories.branch,
        baseBranch: sessionRepositories.baseBranch,
      })
      .from(sessionRepositories)
      .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
      .where(
        and(
          eq(sessionRepositories.sessionId, run.sessionId),
          eq(repositories.workspaceId, session.workspaceId)
        )
      )
      .orderBy(asc(repositories.name))
  ).filter((row) => reachable.has(row.id));
  const branches = new Map(restoreRows.map((r) => [r.id, r.branch]));

  let merges: BranchMergeContext | null = null;
  if (isManagerSessionKind(session.kind)) {
    merges = {
      role: "manager",
      autoMergeDefault: session.autoMerge,
      waitForCi: session.waitForCi,
    };
  } else if (session.kind === "subagent" && session.parentSessionId) {
    // Only delegated work is merged; a conflict fixer's prompt says what to push.
    const [subagent] = await tx
      .select({ spawnedByRunId: subagents.spawnedByRunId })
      .from(subagents)
      .where(eq(subagents.sessionId, run.sessionId));
    if (subagent && subagent.spawnedByRunId !== null) {
      const managerRows = await tx
        .select({
          id: repositories.id,
          repository: repositories.name,
          branch: sessionRepositories.branch,
          defaultBranch: repositories.defaultBranch,
          pushedSha: sessionRepositories.pushedSha,
        })
        .from(sessionRepositories)
        .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
        .where(
          and(
            eq(sessionRepositories.sessionId, session.parentSessionId),
            eq(repositories.workspaceId, session.workspaceId)
          )
        )
        .orderBy(asc(repositories.name));
      merges = {
        role: "subagent",
        managerBranch: workBranchFor(session.parentSessionId),
        managerRepositories: managerRows
          .filter((r) => r.branch !== r.defaultBranch && reachable.has(r.id))
          .map((r) => ({ repository: r.repository, branch: r.branch, pushed: r.pushedSha !== null })),
      };
    }
  }

  return {
    merges,
    git: {
      workBranch: workBranchFor(run.sessionId),
      // The person's commit identity (Settings → Git access), else one per agent.
      author: {
        name: session.authorName || `${run.assignment.agent.name} (ApexBuild)`,
        email: session.authorEmail || DEFAULT_GIT_AUTHOR_EMAIL,
      },
      restore: restoreRows.map(({ repository, branch, baseBranch }) => ({
        repository,
        branch,
        baseBranch,
      })),
    },
    repositories: rows.map(({ repository, credentialId }) => ({
      name: repository.name,
      description: repository.description,
      url: repository.url,
      defaultBranch: repository.defaultBranch,
      canPush: credentialId !== null && !repository.readOnly,
      readOnly: repository.readOnly,
      sessionBranch: branches.get(repository.id) ?? null,
    })),
  };
}

/**
 * `POST /api/runner/runs/:id/git/access`: the URL and a token for one network
 * operation, from the session's person's own access. `access: "write"` needs
 * their credential; a public repository can still be read without one.
 */
export async function gitAccessForRun(
  run: { id: string; sessionId: string; status: string },
  request: GitAccessRequest
): Promise<GitAccessResponse> {
  if (run.status !== "queued" && run.status !== "running") {
    return { ok: false, error: "The run has ended." };
  }
  const session = await sessionUser(db(), run.sessionId);
  if (!session || !session.workspaceId) return { ok: false, error: "The run has ended." };
  return gitAccessInWorkspace(session.workspaceId, session.userId, request);
}

/**
 * The credential for one git operation on a repository of the workspace, by
 * name, on a person's behalf: what `gitAccessForRun` hands a run (its
 * session's person). A repository the person can't reach is refused like an
 * unknown one, naming why.
 */
export async function gitAccessInWorkspace(
  workspaceId: string,
  userId: string | null,
  request: GitAccessRequest
): Promise<GitAccessResponse> {
  const rows = await db()
    .select()
    .from(repositories)
    .where(eq(repositories.workspaceId, workspaceId))
    .orderBy(asc(repositories.name));
  const row = rows.find((r) => r.name === request.repository);
  const reachable = await reachableRepositories(db(), workspaceId, userId);
  if (!row) {
    const names = reachable.map((r) => r.repository.name);
    return {
      ok: false,
      error: names.length
        ? `There's no repository named "${request.repository}". You can use: ${names.join(", ")}.`
        : `There's no repository named "${request.repository}", and there are none you can use.`,
    };
  }

  const credential = await accessCredential(db(), userId, row.id);
  if (!credential && !row.public) {
    return {
      ok: false,
      error: userId
        ? `${row.name} is one of the workspace's repositories, but the person this session works for has no git access to it, so it can't be cloned or pushed here. They can add a token or connect GitHub in ${GIT_ACCESS_SETTINGS}, then connect it in Workspace → Repositories.`
        : `${row.name} is one of the workspace's repositories, but this session belongs to nobody any more, so it has no git access to it.`,
    };
  }
  if (request.access === "write" && row.readOnly) {
    return {
      ok: false,
      error: `${row.name} is read-only in this workspace, so it can't be pushed. A workspace admin can turn that off in Workspace → Repositories.`,
    };
  }
  if (request.access === "write" && !credential) {
    return {
      ok: false,
      error: `${row.name} is public, and the person this session works for has no git access of their own to it, so it can't be pushed. They can add a token or connect GitHub in ${GIT_ACCESS_SETTINGS}, then connect it in Workspace → Repositories.`,
    };
  }

  let auth = null;
  if (credential) {
    try {
      auth = await credentialAuth(credential, { repositoryUrl: row.url, access: request.access });
    } catch (err) {
      if (err instanceof SecretError) {
        return {
          ok: false,
          error:
            credential.kind === "github-app"
              ? `The server's GitHub App key can't be read with the current key, so ${row.name} can't be reached. Ask a server admin to check Settings → GitHub App.`
              : `The access token for ${row.name} (${credential.name}) can't be read with the current key. Ask the user to replace it in ${GIT_ACCESS_SETTINGS}.`,
        };
      }
      if (err instanceof GitHubAppError) {
        return {
          ok: false,
          error: `Couldn't get access to ${row.name} through the GitHub App: ${err.message} Tell the user.`,
        };
      }
      throw err;
    }
    await db()
      .update(gitCredentials)
      .set({ lastUsedAt: new Date() })
      .where(eq(gitCredentials.id, credential.id));
  }

  return {
    ok: true,
    repository: { id: row.id, name: row.name, url: row.url, defaultBranch: row.defaultBranch },
    auth,
  };
}

/**
 * For a row whose branch got new commits: a merged pull request can't take
 * them, so the row forgets it and the new work gets its own. An open one stays.
 */
export const withoutMergedPullRequest = {
  pullRequestNumber: unlessMerged(sessionRepositories.pullRequestNumber),
  pullRequestUrl: unlessMerged(sessionRepositories.pullRequestUrl),
  pullRequestTitle: unlessMerged(sessionRepositories.pullRequestTitle),
  pullRequestState: unlessMerged(sessionRepositories.pullRequestState),
};

function unlessMerged(column: AnyColumn) {
  return sql`case when ${sessionRepositories.pullRequestState} = 'merged' then null else ${column} end`;
}

/** `POST /api/runner/runs/:id/git/state`: remember what the session works on. */
export async function recordGitState(
  run: { sessionId: string },
  report: GitStateReport
): Promise<void> {
  if (!report.repositories.length) return;
  // A report names each repository once; keep the last entry if a runner
  // repeats one, so the upsert can't touch a row twice in one statement.
  const byName = new Map(report.repositories.map((repo) => [repo.repository, repo]));
  const [session] = await db()
    .select({ workspaceId: sessions.workspaceId })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  if (!session?.workspaceId) return;

  const names = [...byName.keys()];
  const rows = await db()
    .select({ id: repositories.id, name: repositories.name })
    .from(repositories)
    .where(
      and(eq(repositories.workspaceId, session.workspaceId), inArray(repositories.name, names))
    );
  const idByName = new Map(rows.map((row) => [row.name, row.id]));
  const values = [...byName.values()].flatMap((repo) => {
    const repositoryId = idByName.get(repo.repository);
    if (!repositoryId) return [];
    return [
      {
        sessionId: run.sessionId,
        repositoryId,
        branch: repo.branch,
        baseBranch: repo.baseBranch,
        pushedSha: repo.pushedSha,
        updatedAt: new Date(),
      },
    ];
  });
  if (!values.length) return;

  // What the rows looked like before: a new commit (or branch) makes the last
  // automatic merge's result stale.
  const before = new Map(
    (
      await db()
        .select({
          repositoryId: sessionRepositories.repositoryId,
          branch: sessionRepositories.branch,
          pushedSha: sessionRepositories.pushedSha,
        })
        .from(sessionRepositories)
        .where(
          and(
            eq(sessionRepositories.sessionId, run.sessionId),
            inArray(
              sessionRepositories.repositoryId,
              values.map((value) => value.repositoryId)
            )
          )
        )
    ).map((row) => [row.repositoryId, row])
  );

  await db()
    .insert(sessionRepositories)
    .values(values)
    .onConflictDoUpdate({
      target: [sessionRepositories.sessionId, sessionRepositories.repositoryId],
      set: {
        branch: sql`excluded.branch`,
        baseBranch: sql`excluded.base_branch`,
        // A null pushedSha means "nothing new": keep the stored value.
        pushedSha: sql`coalesce(excluded.pushed_sha, ${sessionRepositories.pushedSha})`,
        updatedAt: new Date(),
      },
    });

  const changed = values
    .filter((value) => {
      const previous = before.get(value.repositoryId);
      if (!previous) return true;
      const pushedSha = value.pushedSha ?? previous.pushedSha;
      return previous.branch !== value.branch || previous.pushedSha !== pushedSha;
    })
    .map((value) => value.repositoryId);
  if (changed.length) {
    await db()
      .update(sessionRepositories)
      .set({
        ...withoutMergedPullRequest,
        autoMergeState: null,
        autoMergeInto: null,
        autoMergeSha: null,
        autoMergeError: null,
        autoMergeAttempts: 0,
        autoMergeAt: null,
        // The claim stays: the merger that pushed this branch is the one
        // holding it, and it is how an api-mode merge is
        // finished (`finish_merge` with `ready`) after the source was pushed.
      })
      .where(
        and(
          eq(sessionRepositories.sessionId, run.sessionId),
          inArray(sessionRepositories.repositoryId, changed)
        )
      );
  }
}
