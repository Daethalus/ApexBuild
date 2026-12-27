// What every remote MCP server the backend calls for agents shares
// (Executor, docs/executor.md §5, and workspace connectors,
// docs/connectors.md §5): the private-network guard every request goes
// through, the SDK's OAuth client interface over plain values, and how a tool
// result becomes the text a model reads. No database, no product names: each
// caller passes its own label and error type.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import {
  auth,
  discoverAuthorizationServerMetadata,
  discoverOAuthServerInfo,
  refreshAuthorization,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  InvalidClientError,
  InvalidGrantError,
  OAuthError,
  UnauthorizedClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import { clientMetadataUrlFor } from "./oauth-client-metadata.ts";

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** OAuth tokens as a server issued them, and when. */
export type HeldTokens = OAuthTokens & { obtained_at: number };

/** Most characters of one text block passed on; the tool result is capped again by the caller. */
export const MAX_TEXT_BLOCK_CHARS = 200_000;
const MAX_REDIRECTS = 3;

// ---------------------------------------------------------------------------
// Private networks

/** Names that are never public, and literal private, loopback and link-local addresses. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/\.(local|internal|lan|home|corp|intranet)$/.test(host)) return true;
  if (isIP(host)) return isPrivateAddress(host);
  // A bare name without a dot resolves through the server's own search domains.
  return !host.includes(".");
}

/** Loopback, private, link-local, CGNAT, unspecified, multicast and IPv6 local addresses. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase();
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]!);
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (isIP(ip) === 6) {
    return (
      ip === "::" ||
      ip === "::1" ||
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      /^fe[89ab]/.test(ip) ||
      ip.startsWith("ff")
    );
  }
  return true;
}

/** How the guard words its refusals and which error it throws. */
export type GuardOptions = {
  /** Let private addresses and plain `http://` through (the operator's choice). */
  allowPrivate: boolean;
  userAgent: string;
  /** Who sends ApexBuild somewhere: "Executor", "The MCP server". */
  label: string;
  error: (message: string) => Error;
  /**
   * Headers that carry a credential besides `authorization`: dropped, like
   * it, when a redirect leaves the origin.
   */
  sensitiveHeaders?: readonly string[];
};

/** Refuse a URL that leads into the server's own network: by name, then by what the name resolves to. */
async function checkDestination(url: URL, opts: GuardOptions) {
  if (url.protocol !== "https:" && !(opts.allowPrivate && url.protocol === "http:")) {
    throw opts.error(`${opts.label} sent ApexBuild to ${url.origin}, which isn't https.`);
  }
  if (opts.allowPrivate) return;
  if (isPrivateHost(url.hostname)) {
    throw opts.error(`${opts.label} sent ApexBuild to ${url.origin}, which is on a private network.`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return;
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch (err) {
    throw opts.error(`Couldn't find ${url.hostname}: ${errorMessage(err)}`);
  }
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    throw opts.error(`${url.hostname} resolves to a private address; ApexBuild won't call it.`);
  }
}

/**
 * `fetch` for a remote MCP server and its authorization server: each URL
 * checked, redirects followed by hand (at most 3, each checked), credentials
 * dropped when a redirect leaves the origin, a User-Agent of our own.
 */
export function guardedFetch(base: FetchLike, opts: GuardOptions): FetchLike {
  const sensitive = ["authorization", ...(opts.sensitiveHeaders ?? []).map((name) => name.toLowerCase())];
  return async (input, init = {}) => {
    let url = new URL(typeof input === "string" ? input : input.href);
    let request = init;
    for (let hop = 0; ; hop++) {
      await checkDestination(url, opts);
      const headers = new Headers(request.headers);
      headers.set("user-agent", opts.userAgent);
      const res = await base(url, { ...request, headers, redirect: "manual" });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location) return res;
      await res.body?.cancel().catch(() => {});
      if (hop >= MAX_REDIRECTS) throw opts.error(`${opts.label} redirected ApexBuild more than ${MAX_REDIRECTS} times.`);
      const next = new URL(location, url);
      // A redirect to another origin never carries a credential along.
      if (next.origin !== url.origin) for (const name of sensitive) headers.delete(name);
      // 303, and 301/302 after a POST, continue as a GET without a body.
      const asGet = res.status === 303 || ((res.status === 301 || res.status === 302) && request.method === "POST");
      request = asGet ? { ...request, method: "GET", body: undefined, headers } : { ...request, headers };
      url = next;
    }
  };
}

/** `fetch` that gives up after `ms`, on top of the caller's own signal. */
export const withTimeout = (fetchFn: FetchLike, ms: number): FetchLike => (url, init = {}) =>
  fetchFn(url, {
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms),
  });

// ---------------------------------------------------------------------------
// OAuth

/**
 * The SDK's OAuth client interface over plain values: `auth()` reads and
 * writes these fields, and the caller stores what it ends with.
 */
export class HeldAuth implements OAuthClientProvider {
  authorizationUrl: URL | null = null;
  client: OAuthClientInformationMixed | undefined;
  clientMetadataUrl: string | undefined;
  tokenSet: HeldTokens | undefined;
  discovery: OAuthDiscoveryState | undefined;
  verifier: string;

  private readonly opts: {
      redirectUrl: string;
      client?: OAuthClientInformationMixed;
      /** The HTTPS URL of ApexBuild's Client ID Metadata Document (SEP-991). */
      clientMetadataUrl?: string;
      tokens?: HeldTokens;
      discovery?: OAuthDiscoveryState;
      verifier?: string;
      state?: string;
      /** The scope to ask for when the server names none. */
      scope?: string;
      /** Thrown when the code exchange has no verifier. */
      missingVerifier: () => Error;
    };
  
  constructor(
    opts: {
      redirectUrl: string;
      client?: OAuthClientInformationMixed;
      /** The HTTPS URL of ApexBuild's Client ID Metadata Document (SEP-991). */
      clientMetadataUrl?: string;
      tokens?: HeldTokens;
      discovery?: OAuthDiscoveryState;
      verifier?: string;
      state?: string;
      /** The scope to ask for when the server names none. */
      scope?: string;
      /** Thrown when the code exchange has no verifier. */
      missingVerifier: () => Error;
    }
  ) {
    this.opts = opts;
    this.client = opts.client;
    this.clientMetadataUrl = opts.clientMetadataUrl;
    this.tokenSet = opts.tokens;
    this.discovery = opts.discovery;
    this.verifier = opts.verifier ?? "";
  }

  get redirectUrl() {
    return this.opts.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "ApexBuild",
      redirect_uris: [this.opts.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // A public client: the PKCE verifier stands in for a secret.
      token_endpoint_auth_method: "none",
      ...(this.opts.scope && { scope: this.opts.scope }),
    };
  }

  state() {
    return this.opts.state ?? "";
  }

  clientInformation() {
    return this.client;
  }

  saveClientInformation(client: OAuthClientInformationMixed) {
    this.client = client;
  }

  tokens() {
    return this.tokenSet;
  }

  saveTokens(tokens: OAuthTokens) {
    this.tokenSet = { ...tokens, obtained_at: Date.now() };
  }

  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }

  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }

  codeVerifier() {
    if (!this.verifier) throw this.opts.missingVerifier();
    return this.verifier;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "client") this.client = undefined;
    if (scope === "all" || scope === "tokens") this.tokenSet = undefined;
    if (scope === "all" || scope === "verifier") this.verifier = "";
    if (scope === "all" || scope === "discovery") this.discovery = undefined;
  }

  discoveryState() {
    return this.discovery;
  }

  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }
}

/** A completed sign-in: everything needed to call the server and refresh. Stored encrypted. */
export type OAuthGrant = {
  serverUrl: string;
  redirectUrl: string;
  client: OAuthClientInformationMixed;
  tokens: HeldTokens;
  discovery?: OAuthDiscoveryState;
};

/** A sign-in waiting for the browser to come back. Stored encrypted. */
export type PendingOAuthSignIn = {
  serverUrl: string;
  redirectUrl: string;
  client?: OAuthClientInformationMixed;
  codeVerifier: string;
  discovery?: OAuthDiscoveryState;
  /** The scope asked for, when the admin chose one. */
  scope?: string;
};

/** Who the OAuth messages name, and the error they are thrown as. */
export type OAuthContext = {
  /** "Executor", or a connector's name. */
  label: string;
  /** Whether plain `http://` sign-in pages are allowed (private servers). */
  allowHttp: boolean;
  /** `status` is the REST answer; `signIn` says only a new sign-in helps. */
  error: (message: string, status?: number, signIn?: boolean) => Error;
  /** Errors of this kind are passed through as they are. */
  isOwn: (err: unknown) => boolean;
};

/**
 * An HTTPS Client ID Metadata Document URL with a non-root path, or undefined
 * when this install (or the explicit URL) isn't HTTPS: the SDK throws
 * InvalidClientMetadataError for a non-HTTPS URL, which would break local
 * http dev servers. The SDK only uses it when the authorization server
 * advertises `client_id_metadata_document_supported`.
 */
function httpsClientMetadataUrl(redirectUrl: string, candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  try {
    const metadata = new URL(candidate);
    const redirect = new URL(redirectUrl);
    return redirect.protocol === "https:" && metadata.protocol === "https:" && metadata.pathname !== "/"
      ? candidate
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Start a sign-in: discover the server's authorization server, register
 * ApexBuild as a client there (or use `client`: registered before for the
 * same redirect, or a client an admin registered by hand), and build the
 * authorization URL with PKCE and `state`. Servers advertising URL-based
 * client IDs use ApexBuild's Client ID Metadata Document instead of dynamic
 * registration when the origin is https; everything else keeps using DCR.
 * `fetchFn` is already guarded.
 */
export async function startOAuthSignIn(
  opts: {
    serverUrl: string;
    redirectUrl: string;
    state: string;
    client?: OAuthClientInformationMixed;
    scope?: string;
    fetchFn: FetchLike;
    /** Overrides the metadata document URL derived from `redirectUrl`'s origin. */
    clientMetadataUrl?: string;
  },
  ctx: OAuthContext
): Promise<{ authorizationUrl: string; pending: PendingOAuthSignIn }> {
  let candidateMetadataUrl = opts.clientMetadataUrl;
  if (!candidateMetadataUrl) {
    try {
      candidateMetadataUrl = clientMetadataUrlFor(new URL(opts.redirectUrl).origin);
    } catch {
      candidateMetadataUrl = undefined;
    }
  }
  const clientMetadataUrl = httpsClientMetadataUrl(opts.redirectUrl, candidateMetadataUrl);
  const provider = new HeldAuth({
    redirectUrl: opts.redirectUrl,
    client: opts.client,
    ...(clientMetadataUrl && { clientMetadataUrl }),
    state: opts.state,
    scope: opts.scope,
    missingVerifier: () => ctx.error("The sign-in lost its PKCE verifier. Sign in again.", 400, true),
  });
  let result: Awaited<ReturnType<typeof auth>>;
  try {
    result = await auth(provider, {
      serverUrl: opts.serverUrl,
      ...(opts.scope && { scope: opts.scope }),
      fetchFn: opts.fetchFn,
    });
  } catch (err) {
    throw oauthError(err, `Couldn't start the sign-in with ${ctx.label}`, ctx);
  }
  if (result !== "REDIRECT" || !provider.authorizationUrl || !provider.verifier) {
    throw ctx.error(`${ctx.label} didn't ask for a sign-in, so ApexBuild can't get a grant from it.`);
  }
  const authorizationUrl = provider.authorizationUrl;
  if (authorizationUrl.protocol !== "https:" && !(ctx.allowHttp && authorizationUrl.protocol === "http:")) {
    throw ctx.error(`${ctx.label}'s sign-in page isn't served over https.`);
  }
  return {
    authorizationUrl: authorizationUrl.href,
    pending: {
      serverUrl: opts.serverUrl,
      redirectUrl: opts.redirectUrl,
      ...(provider.client && { client: provider.client }),
      codeVerifier: provider.verifier,
      ...(provider.discovery && { discovery: provider.discovery }),
      ...(opts.scope && { scope: opts.scope }),
    },
  };
}

/** Finish a sign-in: trade the code the server sent the browser back with for tokens. */
export async function finishOAuthSignIn(
  pending: PendingOAuthSignIn,
  code: string,
  fetchFn: FetchLike,
  ctx: OAuthContext
): Promise<OAuthGrant> {
  if (!pending.client) throw ctx.error("The sign-in has no registered client. Sign in again.", 400, true);
  const provider = new HeldAuth({
    redirectUrl: pending.redirectUrl,
    client: pending.client,
    discovery: pending.discovery,
    verifier: pending.codeVerifier,
    scope: pending.scope,
    missingVerifier: () => ctx.error("The sign-in lost its PKCE verifier. Sign in again.", 400, true),
  });
  let result: Awaited<ReturnType<typeof auth>>;
  try {
    result = await auth(provider, {
      serverUrl: pending.serverUrl,
      authorizationCode: code,
      ...(pending.scope && { scope: pending.scope }),
      fetchFn,
    });
  } catch (err) {
    throw oauthError(err, `${ctx.label} didn't accept the sign-in`, ctx);
  }
  if (result !== "AUTHORIZED" || !provider.tokenSet?.access_token || !provider.client) {
    throw ctx.error(`${ctx.label} didn't issue a token. Sign in again.`, 424, true);
  }
  return {
    serverUrl: pending.serverUrl,
    redirectUrl: pending.redirectUrl,
    client: provider.client,
    tokens: provider.tokenSet,
    ...(provider.discovery && { discovery: provider.discovery }),
  };
}

/**
 * New tokens for the refresh token. A refusal by the authorization server
 * (`invalid_grant`, an unknown client) is an error with `signIn`: the grant
 * is gone. Anything else (a network error, a 5xx) leaves the grant as it is,
 * for the next call to try again.
 */
export async function refreshOAuthGrant<G extends OAuthGrant>(grant: G, fetchFn: FetchLike, ctx: OAuthContext): Promise<G> {
  const refreshToken = grant.tokens.refresh_token;
  if (!refreshToken) {
    throw ctx.error(`${ctx.label}'s grant expired and has no refresh token. A workspace admin must sign in again.`, 401, true);
  }
  let discovery = grant.discovery;
  try {
    if (!discovery?.authorizationServerUrl) {
      const info = await discoverOAuthServerInfo(grant.serverUrl, { fetchFn });
      discovery = {
        authorizationServerUrl: info.authorizationServerUrl,
        ...(info.authorizationServerMetadata && { authorizationServerMetadata: info.authorizationServerMetadata }),
        ...(info.resourceMetadata && { resourceMetadata: info.resourceMetadata }),
      };
    }
    const metadata =
      discovery.authorizationServerMetadata ??
      (await discoverAuthorizationServerMetadata(discovery.authorizationServerUrl, { fetchFn }));
    const tokens = await refreshAuthorization(discovery.authorizationServerUrl, {
      metadata,
      clientInformation: grant.client,
      refreshToken,
      // Verbatim, as `auth()` sends it: exact-match servers compare strings.
      ...(discovery.resourceMetadata?.resource && { resource: discovery.resourceMetadata.resource }),
      fetchFn,
    });
    return {
      ...grant,
      discovery,
      tokens: {
        ...tokens,
        // A server that doesn't rotate refresh tokens leaves the old one valid.
        refresh_token: tokens.refresh_token ?? refreshToken,
        obtained_at: Date.now(),
      },
    };
  } catch (err) {
    if (err instanceof InvalidGrantError || err instanceof InvalidClientError || err instanceof UnauthorizedClientError) {
      throw ctx.error(
        `${ctx.label} refused to renew the grant (${err.message || err.errorCode}). A workspace admin must sign in again.`,
        401,
        true
      );
    }
    throw oauthError(err, `Couldn't renew the ${ctx.label} grant`, ctx);
  }
}

/** Revoke a grant (RFC 7009), best effort: forgetting it never waits on this. `fetchFn` is already guarded. */
export async function revokeOAuthGrant(grant: OAuthGrant, fetchFn: FetchLike): Promise<boolean> {
  const metadata = grant.discovery?.authorizationServerMetadata as { revocation_endpoint?: unknown } | undefined;
  const endpoint = typeof metadata?.revocation_endpoint === "string" ? metadata.revocation_endpoint : null;
  if (!endpoint) return false;
  let revoked = false;
  for (const [token, hint] of [
    [grant.tokens.refresh_token, "refresh_token"],
    [grant.tokens.access_token, "access_token"],
  ] as const) {
    if (!token) continue;
    try {
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, token_type_hint: hint, client_id: grant.client.client_id }).toString(),
      });
      await res.body?.cancel().catch(() => {});
      revoked ||= res.ok;
    } catch {
      // Best effort: the grant is forgotten here either way.
    }
  }
  return revoked;
}

/** An OAuth failure as a sentence: the server's error code and description. */
export function oauthError(err: unknown, what: string, ctx: OAuthContext): Error {
  if (ctx.isOwn(err)) return err as Error;
  if (err instanceof OAuthError) {
    return ctx.error(`${what}: ${err.errorCode}${err.message ? ` (${err.message})` : ""}.`, 424);
  }
  return ctx.error(`${what}: ${errorMessage(err)}`, 424);
}

/** When the access token stops working, by its `expires_in`; null when the server didn't say. */
export function tokenExpiresAt(tokens: HeldTokens): number | null {
  return typeof tokens.expires_in === "number" && tokens.expires_in > 0
    ? tokens.obtained_at + tokens.expires_in * 1000
    : null;
}

/** Whether the access token expires within `marginMs` and should be renewed before it is used. */
export function expiresWithin(tokens: HeldTokens, marginMs: number, now = Date.now()): boolean {
  const expires = tokenExpiresAt(tokens);
  return expires !== null && expires - now <= marginMs;
}

// ---------------------------------------------------------------------------
// Results

/** One tool's result, as the model reads it. */
export type McpCallResult = { isError: boolean; text: string };

/** A `tools/call` result with its blocks turned into text. */
export function resultText(result: unknown, empty: string): McpCallResult {
  const value = (result ?? {}) as Record<string, unknown>;
  if (!Array.isArray(value.content)) {
    return { isError: false, text: JSON.stringify(value.toolResult ?? null) };
  }
  const parts = value.content.map(blockText).filter(Boolean);
  if (!parts.length && value.structuredContent !== undefined) {
    parts.push(JSON.stringify(value.structuredContent, null, 2));
  }
  return { isError: value.isError === true, text: parts.join("\n\n") || empty };
}

/** One content block as text: text as it is, resources by URI, media described. */
export function blockText(block: unknown): string {
  const value = (block ?? {}) as Record<string, unknown>;
  switch (value.type) {
    case "text":
      return String(value.text ?? "").slice(0, MAX_TEXT_BLOCK_CHARS);
    case "resource": {
      const resource = (value.resource ?? {}) as Record<string, unknown>;
      const text = typeof resource.text === "string" ? `\n${resource.text.slice(0, MAX_TEXT_BLOCK_CHARS)}` : "";
      return `[resource ${String(resource.uri ?? "")}]${text}`;
    }
    case "resource_link":
      return `[resource ${String(value.uri ?? "")}]`;
    case "image":
    case "audio": {
      const size = typeof value.data === "string" ? Buffer.byteLength(value.data, "base64") : 0;
      return `[${value.type} (${String(value.mimeType ?? "unknown type")}, ${size} bytes), not shown]`;
    }
    default:
      return `[a ${String(value.type ?? "content")} block, not shown]`;
  }
}

/** The HTTP status a transport error carries, if it has one. */
export function httpStatus(err: unknown): number | undefined {
  for (let e = err; e instanceof Error; e = e.cause) {
    if ((e instanceof StreamableHTTPError || e instanceof SseError) && typeof e.code === "number" && e.code > 0) {
      return e.code;
    }
  }
  return undefined;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
