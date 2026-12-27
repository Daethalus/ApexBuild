// The rules of OAuth for MCP clients, without the database:
// what a client may register, which authorization requests are acceptable, and
// the metadata that tells clients where everything is. `mcp-oauth-store.ts`
// keeps the clients, grants and tokens.
import { createHash } from "node:crypto";

import { MCP_OAUTH_SCOPE, normalizeMcpResource } from "@apex/protocol/mcp-oauth";

import { currentRequest } from "../http/context.ts";
import { publicUrl } from "./config.ts";

/** An OAuth error response: `code` is the RFC's, `message` its description. */
export class McpOAuthError extends Error {
  readonly code: string;
  readonly status: number;
  
  constructor(
    code: string,
    message: string,
    status = 400
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = "McpOAuthError";
  }
}

export const REGISTRATION_LIMITS = { redirectUris: 10, redirectUri: 500, name: 100 } as const;

/**
 * The MCP endpoint clients may sign in to: `/mcp` on this server, at the
 * address the request came to (`APEX_PUBLIC_URL` when set). Null outside a
 * request without one. Tokens are only ever issued for this one: a request
 * naming another endpoint is a foreign MCP server using ApexBuild's sign-in to
 * be handed a token for the user's account.
 */
export function mcpResource(): string | null {
  const request = currentRequest();
  const origin = publicUrl() ?? (request && new URL(request.url).origin);
  return origin ? normalizeMcpResource(`${origin}/mcp`) : null;
}

export function requireMcpResource(): string {
  const resource = mcpResource();
  if (!resource) throw new McpOAuthError("temporarily_unavailable", "This server doesn't know its own address.", 503);
  return resource;
}

/** The authorization server metadata (RFC 8414) of an ApexBuild origin. */
export function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/api/oauth/token`,
    registration_endpoint: `${issuer}/api/oauth/register`,
    revocation_endpoint: `${issuer}/api/oauth/revoke`,
    scopes_supported: [MCP_OAUTH_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  };
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Schemes a browser runs or opens itself. The consent page navigates to the
 * redirect URI, so `javascript:` there would be script on ApexBuild's origin.
 */
const FORBIDDEN_SCHEMES = new Set([
  "about:",
  "blob:",
  "data:",
  "file:",
  "filesystem:",
  "ftp:",
  "javascript:",
  "vbscript:",
  "view-source:",
  "ws:",
  "wss:",
]);

/** Why a redirect URI can't be registered, or null when it can. */
export function redirectUriProblem(value: unknown): string | null {
  if (typeof value !== "string" || !value) return "it must be a string";
  if (value.length > REGISTRATION_LIMITS.redirectUri) {
    return `it must be at most ${REGISTRATION_LIMITS.redirectUri} characters`;
  }
  if (/[\s\p{C}\\]/u.test(value)) return "it has characters a URL can't have";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "it isn't an absolute URL";
  }
  if (value.includes("#")) return "it can't have a fragment";
  if (url.username || url.password) return "it can't have credentials";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:") {
    return LOOPBACK_HOSTS.has(url.hostname) ? null : "http:// is only for this computer (localhost)";
  }
  // An app's own scheme, such as cursor:// or vscode://.
  return FORBIDDEN_SCHEMES.has(url.protocol) ? `${url.protocol} isn't allowed` : null;
}

/**
 * Whether a request's redirect URI is one the client registered: exactly, or,
 * on this computer, with any port (RFC 8252 §7.3: a native app listens on
 * whichever is free).
 */
export function redirectUriAllowed(registered: readonly string[], requested: string): boolean {
  if (redirectUriProblem(requested)) return false;
  if (registered.includes(requested)) return true;
  const withoutPort = (value: string) => {
    const url = new URL(value);
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null;
    url.port = "";
    return url.href;
  };
  const wanted = withoutPort(requested);
  return wanted !== null && registered.some((uri) => withoutPort(uri) === wanted);
}

/** Where a redirect URI leads, for a person deciding whether to allow it. */
export function redirectTarget(redirectUri: string): { kind: "site" | "computer" | "app"; label: string } {
  const url = new URL(redirectUri);
  if (url.protocol === "https:") return { kind: "site", label: url.host };
  if (url.protocol === "http:") return { kind: "computer", label: url.host };
  return { kind: "app", label: url.protocol.slice(0, -1) };
}

/** A registration request (RFC 7591), reduced to what ApexBuild keeps. */
export function parseRegistration(body: unknown): { name: string; redirectUris: string[] } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new McpOAuthError("invalid_client_metadata", "The body must be a JSON object.");
  }
  const input = body as Record<string, unknown>;
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > REGISTRATION_LIMITS.redirectUris) {
    throw new McpOAuthError(
      "invalid_redirect_uri",
      `redirect_uris must list 1 to ${REGISTRATION_LIMITS.redirectUris} URLs.`
    );
  }
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) {
      throw new McpOAuthError("invalid_redirect_uri", `${String(uri).slice(0, 200)}: ${problem}.`);
    }
  }
  const supports = (field: string, needed: string) => {
    const value = input[field];
    if (value === undefined || value === null) return;
    if (!Array.isArray(value) || !value.includes(needed)) {
      throw new McpOAuthError("invalid_client_metadata", `${field} must include "${needed}".`);
    }
  };
  supports("grant_types", "authorization_code");
  supports("response_types", "code");
  // Shown on the consent page: no line breaks, and nothing invisible or
  // direction-changing that could make it read as something else.
  const name =
    typeof input.client_name === "string"
      ? input.client_name
          .replace(/\s+/g, " ")
          .replace(/\p{C}/gu, "")
          .trim()
          .slice(0, REGISTRATION_LIMITS.name)
      : "";
  return { name: name || "MCP client", redirectUris: [...new Set(uris as string[])] };
}

const AUTHORIZATION_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "resource",
  "scope",
  "state",
] as const;

/** An authorization request's parameters, as the client sent them. */
export type AuthorizationParams = Partial<Record<(typeof AUTHORIZATION_PARAMS)[number], string>>;

/** The known parameters of a query or a JSON body. Each may appear once. */
export function authorizationParams(input: Record<string, unknown>): AuthorizationParams {
  const params: AuthorizationParams = {};
  for (const name of AUTHORIZATION_PARAMS) {
    const value = input[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      throw new McpOAuthError("invalid_request", `The request must have one ${name}.`);
    }
    params[name] = value;
  }
  return params;
}

/** What is left to check once the client and its redirect URI are known good. */
export function checkAuthorizationParams(
  params: AuthorizationParams,
  resource: string
): { codeChallenge: string } {
  if (params.response_type !== "code") {
    throw new McpOAuthError("unsupported_response_type", 'response_type must be "code".');
  }
  if (params.code_challenge_method !== "S256" || !/^[\w-]{43}$/.test(params.code_challenge ?? "")) {
    throw new McpOAuthError("invalid_request", "PKCE with code_challenge_method S256 is required.");
  }
  // Required, not assumed: without it there is no telling which server the
  // client is really signing in to.
  if (!params.resource) {
    throw new McpOAuthError(
      "invalid_target",
      "The app didn't say which MCP server it is signing in to (the resource parameter)."
    );
  }
  if (normalizeMcpResource(params.resource) !== resource) {
    throw new McpOAuthError(
      "invalid_target",
      `The app is signing in to ${params.resource.slice(0, 200)}, which isn't this ApexBuild's MCP server.`
    );
  }
  return { codeChallenge: params.code_challenge! };
}

/** Whether the verifier is the one the code challenge was made from (S256). */
export function pkceMatches(verifier: string | undefined, challenge: string): boolean {
  if (!verifier || !/^[\w.~-]{43,128}$/.test(verifier)) return false;
  return createHash("sha256").update(verifier).digest("base64url") === challenge;
}

/** The redirect URI with the response's parameters, `iss` included (RFC 9207). */
export function authorizationResponse(
  redirectUri: string,
  issuer: string,
  state: string | undefined,
  result: { code: string } | { error: string }
): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(result)) url.searchParams.set(name, value);
  if (state !== undefined) url.searchParams.set("state", state);
  url.searchParams.set("iss", issuer);
  return url.href;
}
