// The network side of workspace connectors: MCP over
// Streamable HTTP or the older HTTP+SSE transport, with whatever
// authentication the admin chose (headers, a query parameter, a bearer token
// from an OAuth sign-in or from client credentials), and the OAuth flows
// themselves. No database here: `connectors.ts` keeps the credentials and
// decides who may call what, so tests drive this module against fake servers.
//
// Every request goes through the private-network guard (`mcp-http.ts`): an
// admin names the URL, so it and every URL the server's metadata points to
// are refused when they lead into the server's own network, unless the
// operator allows it. Credentials only go to the connector's own origin.
import { discoverOAuthServerInfo } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { CONNECTOR_LIMITS, type ConnectorTransport } from "@apex/protocol/connectors";

import { portableInputSchema } from "./connector-schemas.ts";
import {
  errorMessage,
  finishOAuthSignIn,
  guardedFetch,
  httpStatus,
  isPrivateHost,
  isRecord,
  oauthError,
  refreshOAuthGrant,
  resultText,
  revokeOAuthGrant,
  startOAuthSignIn,
  withTimeout,
  type FetchLike,
  type HeldTokens,
  type McpCallResult,
  type OAuthContext,
  type OAuthGrant,
  type PendingOAuthSignIn,
} from "./mcp-http.ts";

/** What ApexBuild calls itself, to the servers and in their logs. */
const CLIENT_INFO = { name: "apexbuild", version: "1.0.0" };
const USER_AGENT = "ApexBuild-Connectors/1.0";
/** OAuth and discovery requests: short, they only move tokens around. */
const OAUTH_TIMEOUT_MS = 15_000;
/** Most characters kept of a tool's description and of the server's instructions. */
export const MAX_TOOL_DESCRIPTION_CHARS = 6_000;
/** Most characters of a tool's input schema kept as the server wrote it. */
const MAX_RAW_SCHEMA_CHARS = 60_000;
/** Most tools read from one server. */
export const MAX_LISTED_TOOLS = 500;

/**
 * A problem with a connector the caller can act on. `signIn` means its OAuth
 * grant is gone (revoked, expired): only an admin signing in again helps.
 * Upstream failures answer 424 Failed Dependency by default: Cloudflare
 * replaces origin 502 and 504 answers with its own HTML page, which would lose
 * the JSON error the UI shows.
 */
export class ConnectorError extends Error {
  readonly status: number;
  readonly signIn: boolean;
  
  constructor(
    message: string,
    /** The HTTP status the REST API answers with. */
    status = 424,
    signIn = false
  ) {
    super(message);
    this.status = status;
    this.signIn = signIn;
    this.name = "ConnectorError";
  }
}

// ---------------------------------------------------------------------------
// URLs

/** Whether the operator lets connectors reach private networks and plain http (`APEX_CONNECTORS_ALLOW_PRIVATE=1`). */
export function privateConnectorsAllowed(): boolean {
  return /^(1|true|yes)$/i.test(process.env.APEX_CONNECTORS_ALLOW_PRIVATE?.trim() ?? "");
}

/**
 * Why `value` can't be a connector's URL, or null when it can: an absolute
 * `https://` URL (plain `http://` only where private servers are allowed)
 * without credentials or a fragment, on a host that isn't obviously private.
 */
export function connectorUrlError(value: string, allowPrivate = privateConnectorsAllowed()): string | null {
  if (!value) return "it is empty";
  if (value.length > CONNECTOR_LIMITS.urlMax) return `it is longer than ${CONNECTOR_LIMITS.urlMax} characters`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "it isn't a URL";
  }
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) {
    return allowPrivate ? "it must start with https:// or http://" : "it must start with https://";
  }
  if (url.username || url.password) return "it may not hold a user name or password: choose Basic auth instead";
  if (url.hash) return "it may not have a #fragment";
  if (!allowPrivate && isPrivateHost(url.hostname)) return "it points into a private network";
  return null;
}

/** The guarded `fetch`, dropping `sensitive` headers when a redirect leaves the origin. */
function guarded(fetchFn: FetchLike | undefined, label: string, sensitive: readonly string[] = []): FetchLike {
  return guardedFetch(fetchFn ?? fetch, {
    allowPrivate: privateConnectorsAllowed(),
    userAgent: USER_AGENT,
    label,
    error: (message) => new ConnectorError(message),
    sensitiveHeaders: sensitive,
  });
}

// ---------------------------------------------------------------------------
// OAuth: a sign-in

/** A completed OAuth sign-in to a connector's server. Stored encrypted. */
export type ConnectorGrant = OAuthGrant;
/** A sign-in waiting for the browser. Stored encrypted. */
export type ConnectorPendingSignIn = PendingOAuthSignIn;

const oauthContext = (label: string): OAuthContext => ({
  label,
  allowHttp: privateConnectorsAllowed(),
  error: (message, status, signIn) => new ConnectorError(message, status, signIn),
  isOwn: (err) => err instanceof ConnectorError,
});

/**
 * Start a sign-in: discover the server's authorization server, register
 * ApexBuild there (or use `client`: the admin's own, or one registered before
 * for the same callback), and build the authorization URL with PKCE.
 */
export function startConnectorSignIn(opts: {
  label: string;
  serverUrl: string;
  redirectUrl: string;
  state: string;
  client?: OAuthClientInformationMixed;
  scope?: string;
  /** ApexBuild's Client ID Metadata Document URL, when the app origin is https. */
  clientMetadataUrl?: string;
  fetchFn?: FetchLike;
}) {
  return startOAuthSignIn(
    {
      serverUrl: opts.serverUrl,
      redirectUrl: opts.redirectUrl,
      state: opts.state,
      client: opts.client,
      scope: opts.scope,
      ...(opts.clientMetadataUrl && { clientMetadataUrl: opts.clientMetadataUrl }),
      fetchFn: withTimeout(guarded(opts.fetchFn, opts.label), OAUTH_TIMEOUT_MS),
    },
    oauthContext(opts.label)
  );
}

/** Finish a sign-in: the code the server sent the browser back with, for tokens. */
export function finishConnectorSignIn(label: string, pending: ConnectorPendingSignIn, code: string, fetchFn?: FetchLike) {
  return finishOAuthSignIn(pending, code, withTimeout(guarded(fetchFn, label), OAUTH_TIMEOUT_MS), oauthContext(label));
}

/** New tokens for the refresh token; a refusal is a `ConnectorError` with `signIn`. */
export function refreshConnectorGrant(label: string, grant: ConnectorGrant, fetchFn?: FetchLike) {
  return refreshOAuthGrant(grant, withTimeout(guarded(fetchFn, label), OAUTH_TIMEOUT_MS), oauthContext(label));
}

/** Revoke a grant at the server, best effort. */
export function revokeConnectorGrant(label: string, grant: ConnectorGrant, fetchFn?: FetchLike) {
  return revokeOAuthGrant(grant, withTimeout(guarded(fetchFn, label), 5_000));
}

// ---------------------------------------------------------------------------
// OAuth: client credentials

/**
 * A token for OAuth's client credentials grant (RFC 6749 §4.4). The token
 * endpoint is `tokenUrl`, or discovered from the server's metadata (RFC 9728,
 * RFC 8414). The client authenticates with HTTP Basic unless the server only
 * advertises `client_secret_post`; a Basic attempt refused as an unknown
 * client is tried once more in the body, for servers that don't advertise.
 */
export async function clientCredentialsToken(opts: {
  label: string;
  serverUrl: string;
  tokenUrl?: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
  fetchFn?: FetchLike;
}): Promise<HeldTokens> {
  const fetcher = withTimeout(guarded(opts.fetchFn, opts.label), OAUTH_TIMEOUT_MS);
  let tokenUrl = opts.tokenUrl?.trim();
  let methods: string[] = [];
  let resource: string | undefined;
  if (!tokenUrl) {
    try {
      const info = await discoverOAuthServerInfo(opts.serverUrl, { fetchFn: fetcher });
      tokenUrl = info.authorizationServerMetadata?.token_endpoint ?? new URL("/token", info.authorizationServerUrl).href;
      methods = info.authorizationServerMetadata?.token_endpoint_auth_methods_supported ?? [];
      resource = info.resourceMetadata?.resource;
    } catch (err) {
      throw oauthError(err, `Couldn't find ${opts.label}'s token endpoint (give its URL in the connector's settings)`, oauthContext(opts.label));
    }
  }
  const request = async (inBody: boolean) => {
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    if (opts.scope?.trim()) body.set("scope", opts.scope.trim());
    if (resource) body.set("resource", resource);
    const headers = new Headers({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
    if (inBody) {
      body.set("client_id", opts.clientId);
      body.set("client_secret", opts.clientSecret);
    } else {
      // RFC 6749 §2.3.1: each part form-encoded before Base64.
      const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
      headers.set("authorization", `Basic ${Buffer.from(`${encode(opts.clientId)}:${encode(opts.clientSecret)}`).toString("base64")}`);
    }
    return fetcher(tokenUrl!, { method: "POST", headers, body: body.toString() });
  };
  const postOnly = methods.length > 0 && !methods.includes("client_secret_basic") && methods.includes("client_secret_post");
  let res: Response;
  try {
    res = await request(postOnly);
    if (!postOnly && !methods.length && (res.status === 400 || res.status === 401)) {
      const refused = (await res.clone().json().catch(() => null)) as { error?: unknown } | null;
      if (refused?.error === "invalid_client") {
        await res.body?.cancel().catch(() => {});
        res = await request(true);
      }
    }
  } catch (err) {
    if (err instanceof ConnectorError) throw err;
    throw new ConnectorError(`Couldn't reach ${opts.label}'s token endpoint: ${errorMessage(err)}`);
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body || typeof body.access_token !== "string") {
    const code = typeof body?.error === "string" ? body.error : `HTTP ${res.status}`;
    const description = typeof body?.error_description === "string" ? ` (${body.error_description.slice(0, 200)})` : "";
    throw new ConnectorError(
      `${opts.label}'s token endpoint refused the client credentials: ${code}${description}. A workspace admin can check them in Workspace → Connectors.`,
      res.ok ? 424 : 401
    );
  }
  return { ...(body as unknown as HeldTokens), token_type: String(body.token_type ?? "Bearer"), obtained_at: Date.now() };
}

// ---------------------------------------------------------------------------
// MCP

/** How every request to the connector's origin is authenticated. */
export type ConnectorRequestAuth = {
  /** Set on each request: Basic, a bearer token, an API key header, custom headers. */
  headers: Record<string, string>;
  /** Added to each request's query: an API key parameter. */
  query: Record<string, string>;
  /**
   * A bearer token that expires (OAuth, client credentials). `fresh` asks
   * for a renewed one: the server refused the last (401).
   */
  token?: (fresh: boolean) => Promise<string>;
};

/** The MCP session a call continues (Streamable HTTP only), and the protocol version it negotiated. */
export type ConnectorMcpSession = { id: string; protocolVersion: string | null };

export type ConnectorCallOptions = {
  /** The connector's name, in messages. */
  label: string;
  url: string;
  /** The transport to try first. */
  transport: "http" | "sse";
  /** Try the other transport when the first one isn't served (`auto`). */
  detect: boolean;
  auth: ConnectorRequestAuth;
  /** Where a conversation's MCP session id lives; absent: a new MCP session for this call. */
  session?: {
    load(): Promise<ConnectorMcpSession | null>;
    save(session: ConnectorMcpSession | null): Promise<void>;
  };
  /** Told which transport worked, when `detect` had to choose. */
  onTransport?: (transport: "http" | "sse") => Promise<void> | void;
  /** The whole call, tokens included, must fit in it. */
  budgetMs: number;
  fetchFn?: FetchLike;
};

/** `fetch` that authenticates every request to the connector's origin, and only those. */
function authenticated(origin: string, auth: ConnectorRequestAuth, bearer: string | null, base: FetchLike): FetchLike {
  return (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.href);
    const headers = new Headers(init.headers);
    if (url.origin === origin) {
      for (const [name, value] of Object.entries(auth.headers)) headers.set(name, value);
      for (const [name, value] of Object.entries(auth.query)) url.searchParams.set(name, value);
      if (bearer) headers.set("authorization", `Bearer ${bearer}`);
    }
    return base(url, { ...init, headers });
  };
}

/** A transport answer that means "not this transport": try the other one. */
function otherTransportMayWork(err: unknown): boolean {
  const status = httpStatus(err);
  if (status) return status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429;
  // Not MCP over this transport at all (an HTML page, a JSON API, a stream that never sends `endpoint`).
  return err instanceof StreamableHTTPError || (err instanceof Error && /SSE error|content type|endpoint/i.test(err.message));
}

/**
 * Connect to the server, run `work`, and close (a Streamable HTTP session
 * stays open on the server's side for the next call). A 401 renews an
 * expiring token and tries once more; a 404 for a remembered MCP session
 * starts a new one; with `detect`, a server that doesn't serve the first
 * transport is tried with the other. None of these ran a tool, so trying
 * again is safe.
 */
export async function withConnectorMcp<T>(
  opts: ConnectorCallOptions,
  work: (client: Client, signal: AbortSignal) => Promise<T>
): Promise<T> {
  const signal = AbortSignal.timeout(opts.budgetMs);
  const url = new URL(opts.url);
  const base = guarded(opts.fetchFn, opts.label, Object.keys(opts.auth.headers));
  let mode = opts.transport;
  let switched = false;
  let firstError: unknown = null;
  let remembered = mode === "http" && opts.session ? await opts.session.load() : null;
  let fresh = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    let bearer: string | null = null;
    if (opts.auth.token) {
      try {
        bearer = await opts.auth.token(fresh);
      } catch (err) {
        throw describe(err, signal, opts);
      }
    }
    const fetcher = authenticated(url.origin, opts.auth, bearer, base);
    const client = new Client(CLIENT_INFO, { capabilities: {} });
    let transport: Transport;
    if (mode === "http") {
      const http = new StreamableHTTPClientTransport(url, { fetch: fetcher, ...(remembered && { sessionId: remembered.id }) });
      if (remembered?.protocolVersion) http.setProtocolVersion(remembered.protocolVersion);
      transport = http;
    } else {
      transport = new SSEClientTransport(url, { fetch: fetcher, eventSourceInit: { fetch: fetcher } });
    }
    let connected = false;
    try {
      await client.connect(transport, { signal, timeout: opts.budgetMs });
      connected = true;
      if (transport instanceof StreamableHTTPClientTransport && !remembered && transport.sessionId && opts.session) {
        remembered = { id: transport.sessionId, protocolVersion: transport.protocolVersion ?? null };
        await opts.session.save(remembered);
      }
      if (switched || opts.detect) await opts.onTransport?.(mode);
      return await work(client, signal);
    } catch (err) {
      const status = httpStatus(err);
      if (status === 401 && opts.auth.token && !fresh) {
        fresh = true;
        continue;
      }
      if (status === 404 && remembered && opts.session) {
        remembered = null;
        await opts.session.save(null);
        continue;
      }
      if (!connected && opts.detect && !switched && !signal.aborted && otherTransportMayWork(err)) {
        switched = true;
        firstError = err;
        mode = mode === "http" ? "sse" : "http";
        remembered = null;
        continue;
      }
      const described = describe(firstError ?? err, signal, opts);
      if (firstError && !signal.aborted) {
        described.message += ` (Tried Streamable HTTP and SSE; the other answered: ${short(errorMessage(err))})`;
      }
      throw described;
    } finally {
      await client.close().catch(() => {});
    }
  }
  throw new ConnectorError(`${opts.label} kept refusing ApexBuild's token. A workspace admin must sign in again in Workspace → Connectors.`, 401, true);
}

/** One of the server's tools, as ApexBuild caches it (`connectors.tools`). */
export type CachedConnectorTool = {
  name: string;
  title?: string;
  description: string;
  /** The input schema as the server wrote it, for `list_connector_tools`. */
  inputSchema: Record<string, unknown>;
  /** The schema it gets as its own platform tool; null when it can't be one. */
  schema: Record<string, unknown> | null;
  readOnly?: boolean;
  destructive?: boolean;
};

/** The server's tools (every page, at most `MAX_LISTED_TOOLS`), its instructions and what it calls itself. */
export async function listConnectorTools(client: Client, signal: AbortSignal) {
  const tools: CachedConnectorTool[] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (let page = 0; page < 25; page++) {
    const result = await client.listTools(cursor ? { cursor } : undefined, { signal });
    for (const tool of result.tools) {
      if (tools.length >= MAX_LISTED_TOOLS) {
        truncated = true;
        break;
      }
      const raw = isRecord(tool.inputSchema) ? (tool.inputSchema as Record<string, unknown>) : { type: "object" };
      const inputSchema = JSON.stringify(raw).length <= MAX_RAW_SCHEMA_CHARS ? raw : { type: "object", description: "(The server's schema is too large to keep.)" };
      const annotations = (tool.annotations ?? {}) as { readOnlyHint?: unknown; destructiveHint?: unknown; title?: unknown };
      const title = typeof tool.title === "string" ? tool.title : typeof annotations.title === "string" ? annotations.title : undefined;
      tools.push({
        name: tool.name,
        ...(title && { title: title.slice(0, 200) }),
        description: (tool.description ?? "").slice(0, MAX_TOOL_DESCRIPTION_CHARS),
        inputSchema,
        schema: portableInputSchema(raw),
        ...(annotations.readOnlyHint === true && { readOnly: true }),
        ...(annotations.destructiveHint === true && annotations.readOnlyHint !== true && { destructive: true }),
      });
    }
    cursor = result.nextCursor;
    if (!cursor || truncated) break;
  }
  const version = client.getServerVersion();
  return {
    tools,
    truncated: truncated || Boolean(cursor),
    instructions: client.getInstructions()?.slice(0, MAX_TOOL_DESCRIPTION_CHARS) ?? null,
    server: version ? { name: String(version.name ?? "").slice(0, 200), version: String(version.version ?? "").slice(0, 100) } : null,
  };
}

/** `tools/call`, with the result's blocks turned into text. */
export async function callConnectorTool(
  client: Client,
  signal: AbortSignal,
  tool: string,
  args: Record<string, unknown>,
  budgetMs: number
): Promise<McpCallResult> {
  const result = await client.callTool({ name: tool, arguments: args }, undefined, { signal, timeout: budgetMs });
  return resultText(result, "(The server returned no content.)");
}

const short = (message: string) => message.replace(/\s+/g, " ").trim().slice(0, 200);

/** A sentence the agent, or the settings page, can act on. */
function describe(err: unknown, signal: AbortSignal, opts: ConnectorCallOptions): ConnectorError {
  if (err instanceof ConnectorError) return err;
  const label = opts.label;
  if (signal.aborted || (err instanceof McpError && err.code === ErrorCode.RequestTimeout)) {
    return new ConnectorError(
      `${label} didn't answer within ${Math.round(opts.budgetMs / 1000)} s. The tool may still have run: check its effects before calling it again, and split long work into shorter calls.`,
      504
    );
  }
  const status = httpStatus(err);
  if (status === 401) {
    return opts.auth.token
      ? new ConnectorError(`${label} refused ApexBuild's token. A workspace admin must sign in again in Workspace → Connectors.`, 401, true)
      : new ConnectorError(
          `${label} refused the credentials ApexBuild sent (HTTP 401). A workspace admin can update them in Workspace → Connectors.`,
          401
        );
  }
  if (status === 403) {
    return new ConnectorError(`${label} refused the call (HTTP 403): its credentials don't give access to it.`, 403);
  }
  if (status === 429) return new ConnectorError(`${label} is rate limiting ApexBuild (HTTP 429). Wait a little and try again.`, 429);
  if (status && status >= 500) return new ConnectorError(`${label} isn't answering (HTTP ${status}). Try again shortly.`, 424);
  if (status) return new ConnectorError(`${label}'s MCP endpoint failed: ${short(errorMessage(err))}`, 424);
  if (err instanceof StreamableHTTPError) {
    return new ConnectorError(`${label} didn't answer as an MCP server (${short(errorMessage(err))}).`, 424);
  }
  if (err instanceof McpError) return new ConnectorError(`${label} answered an error: ${short(errorMessage(err))}`, 400);
  return new ConnectorError(`Couldn't talk to ${label}: ${short(errorMessage(err))}`, 424);
}

/** The transport a connector's settings ask for, as the first one to try. */
export function firstTransport(configured: ConnectorTransport, resolved: "http" | "sse" | null): "http" | "sse" {
  return configured === "auto" ? (resolved ?? "http") : configured;
}
