// The director's GitHub tools: `github_api` makes any
// GitHub API call through one of its user's own GitHub App connections
// (Settings → Git access), as the app, with every
// permission its installation granted; `list_github_connections` shows what
// that reaches. The token never leaves the backend.
//
// Without a connection for a repository's account, the call goes out with the
// access token the user reaches that repository with, as the user. GitHub
// can't narrow such a token, so it only serves the workspace's own
// repositories, within `refusedTokenCall`.
//
// The director acts as the signed-in user, so the workspace named decides the
// reach: in a workspace they administer (and add repositories to) the user
// reaches the whole installation, elsewhere only the workspace's repositories
// they have access to through that connection, which GitHub enforces through
// the token's repository list. Destructive calls wait for the user's
// confirmation (`tool-confirmations.ts`).
import { and, eq } from "drizzle-orm";

import type {
  GitHubApiConfirmationRequest,
  GitHubApiInput,
  ListGitHubConnectionsInput,
} from "@apex/protocol/tools";
import {
  DEFAULT_SESSION_AUTONOMY,
  type SessionAutonomy,
} from "@apex/protocol/sessions";

import { db, type Tx } from "../db/index.ts";
import { gitCredentials, githubInstallations, repositories, repositoryAccess, sessions } from "../db/schema.ts";
import {
  callGitHubApi,
  canonicalJson,
  destructiveReason,
  directorPermissions,
  GitHubApiError,
  MAX_REQUEST_BODY_CHARS,
  parseGitHubApiPath,
  refusedCall,
  refusedTokenCall,
  requestFingerprint,
  acceptHeader,
  type GitHubApiTarget,
} from "../github-api.ts";
import { ownAccessToken, touchRepositoryAccess } from "../git-store.ts";
import { GitHubAppError } from "../github-app.ts";
import { getGitHubApp, githubAppDirectorToken, installationPermissions, manageUrl } from "../github-app-store.ts";
import { SecretError } from "../secrets.ts";
import { requestConfirmation, spendConfirmation } from "../tool-confirmations.ts";
import { listWorkspaces } from "../workspaces-store.ts";
import { accessTo, actor, type Access } from "./director.ts";
import { ToolError, type ToolContext } from "./types.ts";

const json = (value: unknown) => JSON.stringify(value);

/**
 * The session's autonomy level. Unknown sessions
 * fall back to Ask first, so a destructive call can only be auto-approved by
 * a session that chose Automatic approval.
 */
async function sessionAutonomyOf(tx: Tx, sessionId: string): Promise<SessionAutonomy> {
  const [row] = await tx
    .select({ autonomy: sessions.autonomy })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return row?.autonomy ?? DEFAULT_SESSION_AUTONOMY;
}

/** GitHub takes at most this many repositories in one token request. */
const MAX_TOKEN_REPOSITORIES = 500;
/** `list_github_connections` reads at most this many installations' permissions from GitHub. */
const MAX_PERMISSION_READS = 20;
/**
 * How much of a request body, and of the request line, the confirmation
 * shows. The chat keeps the first 4,000 characters of a tool's output
 * (runner/src/output.ts) and its card parses them, so the whole answer
 * stays under that.
 */
const DETAILS_CHARS = 800;
const ACTION_CHARS = 300;

/** One of the user's connections to an installation of the server's GitHub App. */
type Connection = {
  credentialId: string;
  installationId: number;
  account: string;
  accountType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  suspended: boolean;
  allowWorkflowChanges: boolean;
};

/** One of the workspace's repositories on github.com, and the user's own credential for it. */
type WorkspaceRepository = {
  id: string;
  name: string;
  owner: string;
  repo: string;
  readOnly: boolean;
  credentialId: string | null;
  /** The credential's name when it is an access token. */
  accessToken: string | null;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The user's own GitHub connections, the same in every workspace. */
async function connectionsOf(userId: string): Promise<Connection[]> {
  return db()
    .select({
      credentialId: githubInstallations.credentialId,
      installationId: githubInstallations.installationId,
      account: githubInstallations.accountLogin,
      accountType: githubInstallations.accountType,
      repositorySelection: githubInstallations.repositorySelection,
      suspended: githubInstallations.suspended,
      allowWorkflowChanges: githubInstallations.allowWorkflowChanges,
    })
    .from(githubInstallations)
    .innerJoin(gitCredentials, eq(gitCredentials.id, githubInstallations.credentialId))
    .where(and(eq(gitCredentials.userId, userId), eq(gitCredentials.kind, "github-app")))
    .orderBy(githubInstallations.accountLogin);
}

/** The workspace's repositories that live on github.com, by owner and name, with the user's access. */
async function githubRepositoriesOf(workspaceId: string, userId: string): Promise<WorkspaceRepository[]> {
  const rows = await db()
    .select({
      id: repositories.id,
      name: repositories.name,
      url: repositories.url,
      readOnly: repositories.readOnly,
      credentialId: repositoryAccess.credentialId,
      credentialKind: gitCredentials.kind,
      credentialName: gitCredentials.name,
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
    .orderBy(repositories.name);
  const out: WorkspaceRepository[] = [];
  for (const row of rows) {
    let url: URL;
    try {
      url = new URL(row.url);
    } catch {
      continue;
    }
    const [owner, repo, ...more] = url.pathname.replace(/\.git$/, "").split("/").filter(Boolean);
    if (url.host === "github.com" && owner && repo && !more.length) {
      out.push({
        id: row.id,
        name: row.name,
        owner,
        repo,
        readOnly: row.readOnly,
        credentialId: row.credentialId,
        accessToken: row.credentialKind === "token" ? row.credentialName : null,
      });
    }
  }
  return out;
}

/** The workspace's repositories the user reaches through this connection. */
const throughConnection = (own: WorkspaceRepository[], connection: Connection) =>
  own.filter((r) => r.credentialId === connection.credentialId && same(r.owner, connection.account));

/** The workspace's repositories github_api reaches with an access token: no connection is for their account. */
const throughToken = (own: WorkspaceRepository[], connections: Connection[]) =>
  own.filter((r) => r.accessToken !== null && !connections.some((c) => same(c.account, r.owner)));

const fullNames = (list: WorkspaceRepository[]) => list.map((r) => `${r.owner}/${r.repo}`).join(", ");

const TOKEN_REACH =
  "github_api reaches a workspace's tokenRepositories with the user's own access token named there: as the user, with what that token allows, and only on paths under /repos/{owner}/{repo} (no search, GraphQL or organizations).";

/** What the caller reaches through a connection, as list_github_connections says it. */
const reachOf = (admin: boolean) =>
  admin
    ? "every repository the installation can access, and its account (you are a workspace admin)"
    : "only the workspace's own repositories on this account that you have access to (you are a member, not an admin)";

/**
 * The workspace's repository a call reaches with the user's own access token,
 * or null when it goes through a connection: always when one is for the
 * repository's account, or when `account` names another account.
 */
function chooseTokenRepository(
  connections: Connection[],
  target: GitHubApiTarget,
  account: string | undefined,
  own: WorkspaceRepository[]
): WorkspaceRepository | null {
  if (target.kind !== "repository") return null;
  if (account && !same(account.trim().replace(/^@/, ""), target.owner)) return null;
  return (
    throughToken(own, connections).find((r) => same(r.owner, target.owner) && same(r.repo, target.repo)) ?? null
  );
}

/**
 * The connection a call goes through: the one `account` names, else the one
 * for the account the path names, else the user's only one.
 */
function chooseConnection(
  connections: Connection[],
  target: GitHubApiTarget,
  account: string | undefined,
  own: WorkspaceRepository[],
  slug: string
): Connection {
  if (!connections.length) {
    const reached = throughToken(own, connections);
    throw new ToolError(
      `You have no GitHub App connection. Connect one in Settings → Git access → Connect GitHub. Without one, github_api only calls paths under /repos/{owner}/{repo}, for the repositories of workspace ${slug} you reach with an access token of your own: ${
        reached.length
          ? `${fullNames(reached)}.`
          : "there are none. Add a token in Settings → Git access, and the repository in Workspace → Repositories."
      }`
    );
  }
  const accounts = connections.map((c) => c.account).join(", ");
  if (account) {
    const named = connections.find((c) => same(c.account, account.trim().replace(/^@/, "")));
    if (!named) throw new ToolError(`You have no GitHub connection for ${account}. Your connections: ${accounts}.`);
    return named;
  }
  const owner = target.kind === "repository" || target.kind === "account" ? target.owner : null;
  if (owner) {
    const match = connections.find((c) => same(c.account, owner));
    if (match) return match;
    throw new ToolError(
      `You have no GitHub connection for ${owner}. Your connections: ${accounts}. To read another account's public data, name one of them in \`account\`.`
    );
  }
  if (connections.length === 1) return connections[0];
  throw new ToolError(`The path names no account and you have several connections (${accounts}): name one in \`account\`.`);
}

/**
 * The repositories the call's token is for. An admin's token covers the
 * whole installation, narrowed to the repository a /repos path names. A
 * member's covers only the workspace's repositories on the account.
 */
function tokenRepositories(
  access: Access,
  connection: Connection,
  target: GitHubApiTarget,
  own: WorkspaceRepository[]
): string[] | undefined {
  const onAccount = target.kind === "repository" && same(target.owner, connection.account);
  if (access.admin) return onAccount && target.kind === "repository" ? [target.repo] : undefined;

  const mine = throughConnection(own, connection);
  const slug = access.workspace.slug;
  if (onAccount && target.kind === "repository") {
    const match = mine.find((r) => same(r.repo, target.repo));
    if (!match) {
      const names = mine.map((r) => `${r.owner}/${r.repo}`).join(", ") || `none on ${connection.account}`;
      throw new ToolError(
        `${target.owner}/${target.repo} isn't one of workspace ${slug}'s repositories you reach through your GitHub connection for ${connection.account} (${names}). Without the workspace admin role, github_api reaches only those; an admin can add it in Workspace → Repositories, and you connect your access to it there.`
      );
    }
    return [match.repo];
  }
  if (!mine.length) {
    throw new ToolError(
      `You reach none of workspace ${slug}'s repositories through your GitHub connection for ${connection.account}, and without the workspace admin role github_api reaches only the workspace's own repositories.`
    );
  }
  return mine.slice(0, MAX_TOKEN_REPOSITORIES).map((r) => r.repo);
}

/** A problem from GitHub, the app or the secrets key, as the model reads it. */
function toolErrorOf(err: unknown): never {
  if (err instanceof GitHubApiError || err instanceof GitHubAppError) throw new ToolError(err.message);
  if (err instanceof SecretError) {
    throw new ToolError(`The server's GitHub App key can't be used: ${err.message}`);
  }
  throw err;
}

/** What a call is sent with. */
type Route = {
  credentialId: string;
  /** The GitHub account it is for. */
  account: string;
  token: string;
  /** The name of the user's access token, when it goes out with that. */
  accessToken?: string;
};

/** The way to a repository with the user's own access token. Throws `ToolError`. */
async function tokenRoute(userId: string, repository: WorkspaceRepository): Promise<Route> {
  const name = repository.accessToken ?? "";
  let own;
  try {
    own = await ownAccessToken(userId, repository.id);
  } catch (err) {
    if (!(err instanceof SecretError)) throw err;
    throw new ToolError(`Your access token "${name}" can't be used: ${err.message} Its settings are in Settings → Git access.`);
  }
  if (!own) throw new ToolError(`Your access to ${fullNames([repository])} just changed. Try again.`);
  return { ...own, account: repository.owner, accessToken: name };
}

/** What to do when GitHub refuses the user's own access token, when that is what it says. */
function tokenRefusalNote(name: string, status: number, body: unknown): string | undefined {
  if (status === 401) {
    return `GitHub doesn't accept your access token "${name}": it expired or was revoked. Replace it in Settings → Git access.`;
  }
  const text = JSON.stringify(body ?? "").toLowerCase();
  if (status === 403 && text.includes("not accessible by personal access token")) {
    return `Your access token "${name}" doesn't have the permission this call needs, or doesn't cover this repository. Change it on GitHub: https://github.com/settings/personal-access-tokens.`;
  }
  return undefined;
}

/** Where a server admin changes the app's permissions on GitHub. */
const appSettingsUrl = (app: { ownerType: "User" | "Organization"; ownerLogin: string; slug: string }) =>
  app.ownerType === "Organization"
    ? `https://github.com/organizations/${app.ownerLogin}/settings/apps/${app.slug}`
    : `https://github.com/settings/apps/${app.slug}`;

/** What to do when GitHub refuses a call with "Resource not accessible by integration". */
async function permissionRefusalNote(connection: Connection): Promise<string> {
  const app = await getGitHubApp();
  const settings = app ? appSettingsUrl(app) : null;
  const manage = manageUrl({
    id: connection.installationId,
    account: connection.account,
    accountType: connection.accountType,
  });
  return `The GitHub App installation on ${connection.account} hasn't granted the permission this call needs. ${settings ? `A server admin updates the app's permissions on GitHub at ${settings}, then ` : "A server admin updates the app's permissions on GitHub, then "}an owner of ${connection.account} approves the pending request in the installation's settings at ${manage}.`;
}

function details(body: Record<string, unknown> | undefined): string | undefined {
  if (!body || !Object.keys(body).length) return undefined;
  const text =
    typeof body.query === "string" && Object.keys(body).every((k) => k === "query" || k === "variables" || k === "operationName")
      ? `${body.query}${body.variables ? `\nvariables: ${JSON.stringify(body.variables)}` : ""}`
      : JSON.stringify(body, null, 2);
  return text.length > DETAILS_CHARS ? `${text.slice(0, DETAILS_CHARS)}…` : text;
}

export const githubTools = {
  async listGitHubConnections(ctx: ToolContext, input: ListGitHubConnectionsInput) {
    const userId = actor(ctx);
    const app = await getGitHubApp();
    const scopes: Access[] = input.workspace
      ? [await accessTo(ctx, input.workspace)]
      : (await listWorkspaces(userId)).map(({ role, ...workspace }) => ({
          workspace,
          role,
          admin: role === "admin",
        }));

    let reads = 0;
    const workspaces = [];
    const connections = await connectionsOf(userId);
    let tokens = false;
    for (const access of scopes) {
      const own = await githubRepositoriesOf(access.workspace.id, userId);
      const reached = throughToken(own, connections);
      if (!connections.length && !reached.length) continue;
      tokens ||= reached.length > 0;
      const views = [];
      for (const connection of connections) {
        const view: Record<string, unknown> = {
          account: connection.account,
          accountType: connection.accountType,
          repositorySelection: connection.repositorySelection,
          suspended: connection.suspended,
          workflowChanges: connection.allowWorkflowChanges,
          manageUrl: manageUrl({
            id: connection.installationId,
            account: connection.account,
            accountType: connection.accountType,
          }),
          reach: reachOf(access.admin),
          workspaceRepositories: throughConnection(own, connection).map((r) => `${r.owner}/${r.repo}`),
        };
        if (!app) {
          view.problem = "The server has no GitHub App.";
        } else if (reads >= MAX_PERMISSION_READS) {
          view.permissions = "not read: too many connections in one answer; name the workspace";
        } else {
          reads++;
          try {
            view.permissions = directorPermissions(await installationPermissions(connection.credentialId), {
              workflows: connection.allowWorkflowChanges,
              organization: access.admin,
              admin: access.admin,
            });
          } catch (err) {
            if (!(err instanceof GitHubAppError || err instanceof SecretError)) throw err;
            view.problem = err.message;
          }
        }
        views.push(view);
      }
      workspaces.push({
        workspace: access.workspace.slug,
        name: access.workspace.name,
        role: access.role,
        connections: views,
        ...(reached.length && {
          tokenRepositories: reached.map((r) => ({
            repository: `${r.owner}/${r.repo}`,
            accessToken: r.accessToken,
            ...(r.readOnly && { readOnly: true }),
          })),
        }),
      });
    }
    const notes = [
      !app && "The server has no GitHub App: a server admin creates it in Server settings → GitHub App.",
      app &&
        !connections.length &&
        "You have no GitHub connection. Connect one in Settings → Git access → Connect GitHub; your connections serve every workspace you're in.",
      tokens && TOKEN_REACH,
    ].filter(Boolean);
    return json({
      app: app ? { name: app.name, slug: app.slug, owner: app.ownerLogin, settingsUrl: appSettingsUrl(app) } : null,
      ...(notes.length && { note: notes.join(" ") }),
      workspaces,
    });
  },

  async githubApi(ctx: ToolContext, input: GitHubApiInput, tx: Tx) {
    const userId = actor(ctx);
    const access = await accessTo(ctx, input.workspace);

    let parsed;
    let accept;
    try {
      parsed = parseGitHubApiPath(input.path);
      accept = input.accept === undefined ? undefined : acceptHeader(input.accept);
    } catch (err) {
      toolErrorOf(err);
    }
    const refused = refusedCall(parsed);
    if (refused) throw new ToolError(refused);
    const body = input.method === "GET" ? undefined : input.body;
    if (input.method === "GET" && input.body && Object.keys(input.body).length) {
      throw new ToolError("A GET has no body: put its parameters in the path's query (?state=open&per_page=50).");
    }
    if (body && canonicalJson(body).length > MAX_REQUEST_BODY_CHARS) {
      throw new ToolError(`The body is over ${MAX_REQUEST_BODY_CHARS.toLocaleString("en-US")} characters.`);
    }

    const connections = await connectionsOf(userId);
    const own = await githubRepositoriesOf(access.workspace.id, userId);
    const repository = chooseTokenRepository(connections, parsed.target, input.account, own);
    let connection: Connection | null = null;
    let route: Route;
    if (repository) {
      const refusedToken = refusedTokenCall(input.method, parsed, {
        admin: access.admin,
        readOnly: repository.readOnly,
      });
      if (refusedToken) throw new ToolError(refusedToken);
      route = await tokenRoute(userId, repository);
    } else {
      connection = chooseConnection(connections, parsed.target, input.account, own, access.workspace.slug);
      const scope = tokenRepositories(access, connection, parsed.target, own);
      try {
        const { token } = await githubAppDirectorToken(connection.credentialId, {
          repositories: scope,
          admin: access.admin,
        });
        route = { credentialId: connection.credentialId, account: connection.account, token };
      } catch (err) {
        toolErrorOf(err);
      }
    }

    const action = `${input.method} ${parsed.path}`;
    const reason = destructiveReason(input.method, parsed, body);
    let automaticApproval = false;
    if (reason) {
      // Automatic approval: the session's autonomy level approves this call,
      // so it goes straight through without a confirmation code.
      if ((await sessionAutonomyOf(tx, ctx.sessionId)) === "automatic") {
        automaticApproval = true;
      } else {
        const fingerprint = requestFingerprint({
          workspaceId: access.workspace.id,
          credentialId: route.credentialId,
          method: input.method,
          path: parsed.path,
          body,
          accept,
        });
        if (!input.confirmation) {
          const { code, expiresAt } = await requestConfirmation({
            sessionId: ctx.sessionId,
            userId,
            runId: ctx.run.id,
            tool: "github_api",
            fingerprint,
            action,
            reason,
          });
          const shown = details(body);
          return json({
            confirmationRequired: true,
            code,
            action: action.length > ACTION_CHARS ? `${action.slice(0, ACTION_CHARS)}…` : action,
            reason,
            ...(shown && { details: shown }),
            workspace: access.workspace.slug,
            account: route.account,
            expiresAt: expiresAt.toISOString(),
            instructions: `Nothing was sent to GitHub: the user must confirm this call first, because ${reason}. Tell them exactly what it will do and why, ask them to reply "confirm ${code}" (the chat shows them a Confirm button), and end your turn. Only when their next message is "confirm ${code}", make the same call again with confirmation "${code}". If they say anything else, don't make it. The code works once, for this exact request, until ${expiresAt.toISOString()}.`,
          } satisfies GitHubApiConfirmationRequest);
        }
        const problem = await spendConfirmation({
          sessionId: ctx.sessionId,
          userId,
          runId: ctx.run.id,
          tool: "github_api",
          fingerprint,
          code: input.confirmation,
        });
        if (problem) throw new ToolError(problem);
      }
    }

    try {
      const response = await callGitHubApi(route.token, { method: input.method, path: parsed.path, body, accept });
      if (repository) await touchRepositoryAccess(db(), userId, repository.id);
      const refusedPermission =
        response.status === 403 &&
        JSON.stringify(response.body ?? "").toLowerCase().includes("resource not accessible by integration");
      const note =
        route.accessToken !== undefined
          ? tokenRefusalNote(route.accessToken, response.status, response.body)
          : connection && refusedPermission
            ? await permissionRefusalNote(connection)
            : undefined;
      return json({
        request: action,
        workspace: access.workspace.slug,
        account: route.account,
        ...(route.accessToken !== undefined && { accessToken: route.accessToken }),
        ...(automaticApproval && { approval: "automatic" }),
        ...response,
        ...(note && { note }),
      });
    } catch (err) {
      toolErrorOf(err);
    }
  },
};
