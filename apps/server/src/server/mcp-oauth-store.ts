// OAuth for MCP clients: the clients that registered, the
// grants people gave them, and the tokens of each grant (tables
// `mcp_oauth_*` in `./db/schema`).
//
// A grant is one "Allow" on the consent page. Its code is exchanged once for
// an access token and a refresh token; each refresh token is exchanged once
// for the next pair. A code or refresh token that comes back later was copied,
// so its grant is deleted, which stops every token of it. Like API keys, only
// SHA-256 hashes are stored.
import { createHash, randomBytes } from "node:crypto";

import { and, count, eq, gt, isNull, lt, max, min, notExists, or, sql } from "drizzle-orm";

import { MCP_ACCESS_TOKEN_PREFIX, MCP_OAUTH_SCOPE, normalizeMcpResource } from "@apex/protocol/mcp-oauth";

import type { AuthUser } from "../lib/auth/types.ts";
import type { ConnectedApp } from "../lib/mcp-oauth/types.ts";

import { providerRows, toAuthUser } from "./auth-store.ts";
import { publicUrl } from "./config.ts";
import { ago, db, isUuid, type Tx } from "./db/index.ts";
import {
  mcpOauthClients,
  type McpOauthClientRow,
  type McpOauthGrantRow,
  mcpOauthGrants,
  mcpOauthTokens,
  users,
} from "./db/schema.ts";
import {
  type AuthorizationParams,
  checkAuthorizationParams,
  McpOAuthError,
  mcpResource,
  parseRegistration,
  pkceMatches,
  redirectUriAllowed,
  requireMcpResource,
} from "./mcp-oauth-core.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const CODE_TTL_MS = 5 * MINUTE;
export const ACCESS_TTL_MS = 60 * MINUTE;
/** Renewed by every refresh: a client unused for this long signs in again. */
const REFRESH_TTL_MS = 30 * DAY;

/**
 * How long the API still takes an access token after it expired. The MCP
 * server turns an expired token away when a call *starts* (`mayStartCall`),
 * but `chat` and `wait_for_run` then poll the API with it for up to 15
 * minutes, and must not fail halfway.
 */
const RUNNING_CALL_GRACE_MS = 20 * MINUTE;

/**
 * A refresh token may be exchanged again this soon after the first time: two
 * windows of one client refresh at once, or a response got lost.
 */
const REFRESH_REUSE_GRACE_MS = MINUTE;

/** Registration is open to anyone, so clients nobody allowed are few and short-lived. */
const UNUSED_CLIENT_TTL_MS = DAY;
const UNUSED_CLIENT_LIMIT = 5_000;
/** A client whose last grant is gone is kept this long: it may come back with the same id. */
const IDLE_CLIENT_TTL_MS = 90 * DAY;

/** Requests update `last_used_at` at most this often, like API keys. */
const LAST_USED_UPDATE_MS = MINUTE;

const PREFIXES = { code: "apexac_", access: MCP_ACCESS_TOKEN_PREFIX, refresh: "apexrt_" } as const;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

async function mint(tx: Tx, grantId: string, kind: keyof typeof PREFIXES, ttlMs: number): Promise<string> {
  const token = `${PREFIXES[kind]}${randomBytes(32).toString("base64url")}`;
  await tx.insert(mcpOauthTokens).values({
    grantId,
    kind,
    tokenHash: hash(token),
    expiresAt: new Date(Date.now() + ttlMs),
  });
  return token;
}

/** Register a client (RFC 7591). Also forgets the clients nobody uses. */
export async function registerClient(body: unknown): Promise<McpOauthClientRow> {
  const { name, redirectUris } = parseRegistration(body);
  await db()
    .delete(mcpOauthClients)
    .where(
      and(
        or(
          and(isNull(mcpOauthClients.lastAuthorizedAt), lt(mcpOauthClients.createdAt, ago(UNUSED_CLIENT_TTL_MS))),
          lt(mcpOauthClients.lastAuthorizedAt, ago(IDLE_CLIENT_TTL_MS))
        ),
        notExists(
          db().select({ id: mcpOauthGrants.id }).from(mcpOauthGrants).where(eq(mcpOauthGrants.clientId, mcpOauthClients.id))
        )
      )
    );
  const [unused] = await db()
    .select({ clients: count() })
    .from(mcpOauthClients)
    .where(isNull(mcpOauthClients.lastAuthorizedAt));
  if (unused.clients >= UNUSED_CLIENT_LIMIT) {
    throw new McpOAuthError("temporarily_unavailable", "Too many apps registered today. Try again later.", 429);
  }
  const [row] = await db().insert(mcpOauthClients).values({ name, redirectUris }).returning();
  return row;
}

export type AuthorizationRequest = {
  client: McpOauthClientRow;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  state: string | undefined;
};

/**
 * Check an authorization request, for the consent page and again for its
 * answer. A bad one throws and is shown to the user, never redirected: anyone
 * can register a client, so redirecting on errors would let any link through
 * ApexBuild lead anywhere (RFC 9700 §4.11.2).
 */
export async function authorizationRequest(params: AuthorizationParams): Promise<AuthorizationRequest> {
  const resource = requireMcpResource();
  const [client] = isUuid(params.client_id)
    ? await db().select().from(mcpOauthClients).where(eq(mcpOauthClients.id, params.client_id))
    : [];
  if (!client) {
    throw new McpOAuthError(
      "invalid_client",
      "ApexBuild doesn't know this app, or its registration expired. Remove the connection in the app and add it again."
    );
  }
  if (!params.redirect_uri || !redirectUriAllowed(client.redirectUris, params.redirect_uri)) {
    throw new McpOAuthError("invalid_request", "The app asked to be sent somewhere it didn't register.");
  }
  const { codeChallenge } = checkAuthorizationParams(params, resource);
  return { client, redirectUri: params.redirect_uri, codeChallenge, resource, state: params.state };
}

/** The user allowed the request: a new grant, and its authorization code. */
export async function createGrant(userId: string, request: AuthorizationRequest): Promise<string> {
  return db().transaction(async (tx) => {
    // The user's grants nothing can use any more go with it.
    await tx.delete(mcpOauthGrants).where(
      and(
        eq(mcpOauthGrants.userId, userId),
        notExists(
          tx
            .select({ id: mcpOauthTokens.id })
            .from(mcpOauthTokens)
            .where(
              and(eq(mcpOauthTokens.grantId, mcpOauthGrants.id), gt(mcpOauthTokens.expiresAt, ago(RUNNING_CALL_GRACE_MS)))
            )
        )
      )
    );
    await tx
      .update(mcpOauthClients)
      .set({ lastAuthorizedAt: new Date() })
      .where(eq(mcpOauthClients.id, request.client.id));
    const [grant] = await tx
      .insert(mcpOauthGrants)
      .values({
        userId,
        clientId: request.client.id,
        resource: request.resource,
        redirectUri: request.redirectUri,
        codeChallenge: request.codeChallenge,
      })
      .returning({ id: mcpOauthGrants.id });
    return mint(tx, grant.id, "code", CODE_TTL_MS);
  });
}

/** A token endpoint response (RFC 6749 §5.1). */
export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

/**
 * Exchange a code or a refresh token for the next pair of tokens. `check`
 * says why this grant can't have them. A token used before deletes the grant.
 */
async function exchange(
  kind: "code" | "refresh",
  token: string | undefined,
  clientId: string,
  requestedResource: string | undefined,
  check: (grant: McpOauthGrantRow) => string | null
): Promise<TokenResponse> {
  const resource = requireMcpResource();
  const what = kind === "code" ? "authorization code" : "refresh token";
  if (!token) throw new McpOAuthError("invalid_request", `The ${what} is missing.`);
  // Errors are returned, not thrown, so the deletion of a reused token's grant
  // is committed. The lock makes two exchanges of one token take turns.
  const result = await db().transaction(async (tx): Promise<TokenResponse | McpOAuthError> => {
    const invalid = (why: string) => new McpOAuthError("invalid_grant", why);
    const [row] = await tx
      .select({ token: mcpOauthTokens, grant: mcpOauthGrants })
      .from(mcpOauthTokens)
      .innerJoin(mcpOauthGrants, eq(mcpOauthGrants.id, mcpOauthTokens.grantId))
      .where(and(eq(mcpOauthTokens.tokenHash, hash(token)), eq(mcpOauthTokens.kind, kind)));
    if (!row || row.grant.clientId !== clientId || row.token.expiresAt.getTime() <= Date.now()) {
      return invalid(`The ${what} is unknown, revoked or expired.`);
    }
    const { usedAt } = row.token;
    if (usedAt && (kind === "code" || Date.now() - usedAt.getTime() > REFRESH_REUSE_GRACE_MS)) {
      await tx.delete(mcpOauthGrants).where(eq(mcpOauthGrants.id, row.grant.id));
      return invalid(`The ${what} was already used, so the app was disconnected. Sign in again.`);
    }
    if (row.grant.resource !== resource) return invalid("The MCP server's address changed. Sign in again.");
    if (requestedResource !== undefined && normalizeMcpResource(requestedResource) !== resource) {
      return new McpOAuthError("invalid_target", "The token is for another MCP server.");
    }
    const problem = check(row.grant);
    if (problem) return invalid(problem);

    if (!usedAt) {
      await tx.update(mcpOauthTokens).set({ usedAt: new Date() }).where(eq(mcpOauthTokens.id, row.token.id));
    }
    await tx
      .delete(mcpOauthTokens)
      .where(and(eq(mcpOauthTokens.grantId, row.grant.id), lt(mcpOauthTokens.expiresAt, ago(RUNNING_CALL_GRACE_MS))));
    return {
      access_token: await mint(tx, row.grant.id, "access", ACCESS_TTL_MS),
      token_type: "Bearer",
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: await mint(tx, row.grant.id, "refresh", REFRESH_TTL_MS),
      scope: MCP_OAUTH_SCOPE,
    };
  });
  if (result instanceof McpOAuthError) throw result;
  return result;
}

/** The token endpoint: a code or a refresh token for new tokens. */
export async function exchangeToken(params: Record<string, string | undefined>): Promise<TokenResponse> {
  const { client_id: clientId, grant_type: grantType, resource } = params;
  const [client] = isUuid(clientId)
    ? await db().select({ id: mcpOauthClients.id }).from(mcpOauthClients).where(eq(mcpOauthClients.id, clientId))
    : [];
  // The error that makes clients register again.
  if (!client) throw new McpOAuthError("invalid_client", "ApexBuild doesn't know this client_id.", 401);
  if (grantType === "authorization_code") {
    return exchange("code", params.code, client.id, resource, (grant) => {
      // Optional with PKCE (OAuth 2.1), but never wrong.
      if (params.redirect_uri !== undefined && params.redirect_uri !== grant.redirectUri) {
        return "redirect_uri isn't the one the code was issued for.";
      }
      return pkceMatches(params.code_verifier, grant.codeChallenge) ? null : "code_verifier doesn't match.";
    });
  }
  if (grantType === "refresh_token") {
    return exchange("refresh", params.refresh_token, client.id, resource, () => null);
  }
  throw new McpOAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
}

/** A client signs itself out (RFC 7009): any token of a grant ends the grant. */
export async function revokeToken(token: string | undefined, clientId: string | undefined): Promise<void> {
  if (!token || !isUuid(clientId)) return;
  const [row] = await db()
    .select({ grantId: mcpOauthTokens.grantId })
    .from(mcpOauthTokens)
    .innerJoin(mcpOauthGrants, eq(mcpOauthGrants.id, mcpOauthTokens.grantId))
    .where(and(eq(mcpOauthTokens.tokenHash, hash(token)), eq(mcpOauthGrants.clientId, clientId)));
  if (row) await db().delete(mcpOauthGrants).where(eq(mcpOauthGrants.id, row.grantId));
}

/** The grant and user of an access token that expired at most `graceMs` ago. */
async function accessToken(token: string, graceMs: number) {
  if (!token.startsWith(PREFIXES.access)) return null;
  // The address can only change under a configured one: without it, the
  // built-in MCP endpoint calls the API at another address than its clients'.
  const resource = publicUrl() ? mcpResource() : null;
  const [row] = await db()
    .select({ grant: mcpOauthGrants, user: users })
    .from(mcpOauthTokens)
    .innerJoin(mcpOauthGrants, eq(mcpOauthGrants.id, mcpOauthTokens.grantId))
    .innerJoin(users, eq(users.id, mcpOauthGrants.userId))
    .where(
      and(
        eq(mcpOauthTokens.tokenHash, hash(token)),
        eq(mcpOauthTokens.kind, "access"),
        gt(mcpOauthTokens.expiresAt, ago(graceMs)),
        resource ? eq(mcpOauthGrants.resource, resource) : undefined
      )
    );
  return row ?? null;
}

/** Whether an MCP request with this access token may start: it hasn't expired. */
export async function mayStartCall(token: string): Promise<boolean> {
  return (await accessToken(token, 0)) !== null;
}

/** The account an access token acts as, or null. The counterpart of `apiKeyUser`. */
export async function accessTokenUser(token: string): Promise<AuthUser | null> {
  const row = await accessToken(token, RUNNING_CALL_GRACE_MS);
  if (!row) return null;
  if (Date.now() - (row.grant.lastUsedAt?.getTime() ?? 0) > LAST_USED_UPDATE_MS) {
    await db().update(mcpOauthGrants).set({ lastUsedAt: new Date() }).where(eq(mcpOauthGrants.id, row.grant.id));
  }
  return toAuthUser(row.user, await providerRows(row.user.id));
}

/** The apps that can still act as this user, the latest connected first. */
export async function listConnectedApps(userId: string): Promise<ConnectedApp[]> {
  const connectedAt = min(mcpOauthGrants.createdAt);
  const rows = await db()
    .select({
      id: mcpOauthClients.id,
      name: mcpOauthClients.name,
      connectedAt,
      lastUsedAt: max(mcpOauthGrants.lastUsedAt),
    })
    .from(mcpOauthGrants)
    .innerJoin(mcpOauthClients, eq(mcpOauthClients.id, mcpOauthGrants.clientId))
    .innerJoin(
      mcpOauthTokens,
      and(
        eq(mcpOauthTokens.grantId, mcpOauthGrants.id),
        eq(mcpOauthTokens.kind, "refresh"),
        isNull(mcpOauthTokens.usedAt),
        gt(mcpOauthTokens.expiresAt, new Date())
      )
    )
    .where(eq(mcpOauthGrants.userId, userId))
    .groupBy(mcpOauthClients.id)
    .orderBy(sql`${connectedAt} desc`);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    connectedAt: row.connectedAt!.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  }));
}

/** Disconnect an app from this account. False when it isn't connected to it. */
export async function disconnectApp(userId: string, clientId: string): Promise<boolean> {
  const deleted = await db()
    .delete(mcpOauthGrants)
    .where(and(eq(mcpOauthGrants.userId, userId), eq(mcpOauthGrants.clientId, clientId)))
    .returning({ id: mcpOauthGrants.id });
  return deleted.length > 0;
}
