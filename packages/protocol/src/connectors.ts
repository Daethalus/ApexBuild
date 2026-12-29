// Connectors: remote MCP servers a workspace admin adds
// in Workspace → Connectors, like custom connectors in Claude. ApexBuild keeps
// each server's URL and credentials (a bearer token, an API key in a header
// or the query string, Basic auth, custom headers, an OAuth sign-in or OAuth
// client credentials), encrypted, and calls the server on the agents' behalf:
// every manager, subagent, task session and workflow node of the workspace
// gets its tools, on every runtime, and no credential ever reaches a sandbox.
//
// Shared by the backend, the settings page and the chat's tool summaries.

/**
 * How ApexBuild authenticates to a connector's server:
 *
 * - `none`: no credential (a public server, or one that only needs custom headers).
 * - `bearer`: `Authorization: Bearer <token>`, for API keys and personal access tokens.
 * - `header`: an API key in a header of the server's choosing (`X-API-Key: <key>`).
 * - `basic`: `Authorization: Basic base64(user:password)`.
 * - `query`: an API key as a query parameter of every request (`?api_key=<key>`).
 * - `oauth`: an admin signs in on the server's own page (MCP authorization:
 *   discovery, dynamic client registration or a client ID of your own, PKCE).
 *   Tokens are refreshed as they expire.
 * - `client_credentials`: OAuth's machine-to-machine grant with a client ID
 *   and secret; ApexBuild fetches and renews the token itself.
 *
 * Custom headers can be added to any of them.
 */
export const CONNECTOR_AUTH_TYPES = ["none", "bearer", "header", "basic", "query", "oauth", "client_credentials"] as const;

export type ConnectorAuthType = (typeof CONNECTOR_AUTH_TYPES)[number];

export const isConnectorAuthType = (value: unknown): value is ConnectorAuthType =>
  typeof value === "string" && (CONNECTOR_AUTH_TYPES as readonly string[]).includes(value);

/** How each auth type reads in Settings. */
export const CONNECTOR_AUTH_LABELS: Record<ConnectorAuthType, string> = {
  none: "None",
  bearer: "Bearer token",
  header: "API key in a header",
  basic: "Basic auth (user name and password)",
  query: "API key in the URL's query",
  oauth: "OAuth (sign in)",
  client_credentials: "OAuth client credentials",
};

/**
 * How ApexBuild talks to the server: `http` is MCP's Streamable HTTP, `sse`
 * the older HTTP+SSE transport, `auto` tries Streamable HTTP and falls back
 * to SSE, then remembers what worked.
 */
export const CONNECTOR_TRANSPORTS = ["auto", "http", "sse"] as const;

export type ConnectorTransport = (typeof CONNECTOR_TRANSPORTS)[number];

export const isConnectorTransport = (value: unknown): value is ConnectorTransport =>
  typeof value === "string" && (CONNECTOR_TRANSPORTS as readonly string[]).includes(value);

/** The part of a connector's authentication that isn't secret: shown in Settings as it is. */
export type ConnectorAuthConfig = {
  type: ConnectorAuthType;
  /** `header`: the header that carries the key, e.g. `X-API-Key`. */
  headerName?: string;
  /** `basic`: the user name. */
  username?: string;
  /** `query`: the query parameter that carries the key, e.g. `api_key`. */
  queryParam?: string;
  /**
   * `oauth`: a client registered with the server beforehand, for servers
   * without dynamic client registration (optional). `client_credentials`:
   * the client (required).
   */
  clientId?: string;
  /** `oauth` and `client_credentials`: the scopes to ask for, space-separated (optional). */
  scope?: string;
  /** `client_credentials`: the token endpoint; discovered from the server when empty. */
  tokenUrl?: string;
};

/** The secrets an admin writes. Never read back: a field left out keeps its stored value. */
export type ConnectorSecretsInput = {
  /** `bearer`: the token, with or without the `Bearer ` prefix. */
  token?: string;
  /** `header`: the key. */
  headerValue?: string;
  /** `basic`: the password. */
  password?: string;
  /** `query`: the key. */
  queryValue?: string;
  /** `oauth` (optional) and `client_credentials`: the client secret. */
  clientSecret?: string;
};

export type ConnectorSecretName = keyof ConnectorSecretsInput;

export const CONNECTOR_SECRET_NAMES = ["token", "headerValue", "password", "queryValue", "clientSecret"] as const satisfies readonly ConnectorSecretName[];

/** Which secrets the auth type needs, and which it may have. */
export const CONNECTOR_AUTH_SECRETS: Record<ConnectorAuthType, { required: ConnectorSecretName[]; optional: ConnectorSecretName[] }> = {
  none: { required: [], optional: [] },
  bearer: { required: ["token"], optional: [] },
  header: { required: ["headerValue"], optional: [] },
  // Some APIs take the key as the user name and no password (Stripe).
  basic: { required: [], optional: ["password"] },
  query: { required: ["queryValue"], optional: [] },
  oauth: { required: [], optional: ["clientSecret"] },
  client_credentials: { required: ["clientSecret"], optional: [] },
};

/** A custom header as an admin writes it. A header without `value` keeps the stored value of that name. */
export type ConnectorHeaderInput = { name: string; value?: string };

/**
 * - `ready`: agents get its tools.
 * - `disabled`: an admin turned it off; agents don't get it.
 * - `needs_sign_in`: an OAuth connector nobody signed in to yet.
 * - `expired`: the OAuth sign-in was revoked or couldn't be renewed; an admin must sign in again.
 * - `error`: ApexBuild couldn't list its tools yet (see `lastError`); agents don't get it.
 */
export type ConnectorStatus = "ready" | "disabled" | "needs_sign_in" | "expired" | "error";

/** One of the server's tools, as Settings lists it. */
export type ConnectorToolInfo = {
  /** The server's own name for it. */
  name: string;
  title?: string;
  description: string;
  /** An admin hasn't turned it off. */
  enabled: boolean;
  /**
   * The tool name agents call it by (`<slug>__<tool>`), or null when it is
   * only reachable through `call_connector_tool`: its input schema isn't one
   * every runtime accepts, or the run's tool limit was reached.
   */
  toolName: string | null;
  /** The server says it only reads (`readOnlyHint`). */
  readOnly?: boolean;
  /** The server says it may destroy data (`destructiveHint`). */
  destructive?: boolean;
};

/** A connector as Workspace → Connectors shows it (admins). */
export type ConnectorInfo = {
  id: string;
  name: string;
  /** The prefix of its tools' names, e.g. `linear` in `linear__create_issue`. */
  slug: string;
  url: string;
  transport: ConnectorTransport;
  /** What auto-detection settled on, when it did. */
  resolvedTransport: "http" | "sse" | null;
  /** What agents should know about it, written by an admin. */
  description: string;
  enabled: boolean;
  status: ConnectorStatus;
  auth: ConnectorAuthConfig;
  /** Which secrets are stored (never their values). */
  secrets: Record<ConnectorSecretName, boolean>;
  /** Custom header names; their values are secret. */
  headers: string[];
  /** What the server said about itself at `initialize`. */
  server: { name?: string; version?: string } | null;
  tools: ConnectorToolInfo[];
  /** When ApexBuild last listed the tools. */
  checkedAt: string | null;
  /** What the last check, sign-in or call ran into. */
  lastError: string | null;
  /** `oauth`: who signed in, when. */
  connectedBy: { id: string; name: string; email: string } | null;
  connectedAt: string | null;
  /** `oauth`: a sign-in someone started and hasn't finished. */
  pending: { by: string | null; expiresAt: string } | null;
  createdAt: string;
  updatedAt: string;
};

/** `GET /api/workspaces/:workspace/connectors`. */
export type ConnectorsInfo = {
  connectors: ConnectorInfo[];
  /** At most this many connector tools are their own tool in a run; the rest go through `call_connector_tool`. */
  maxDirectTools: number;
  /** The longest an agent's call waits for a server, in seconds. */
  callSeconds: number;
  /** Where OAuth servers send the browser back: register it with servers that need a client of your own. */
  callbackUrl: string;
  /** Whether servers on private networks and plain `http://` may be added (`APEX_CONNECTORS_ALLOW_PRIVATE`). */
  allowPrivate: boolean;
};

/** `POST /api/workspaces/:workspace/connectors`: a new connector. */
export type ConnectorCreateRequest = {
  name: string;
  url: string;
  /** Default: derived from the name. */
  slug?: string;
  transport?: ConnectorTransport;
  description?: string;
  enabled?: boolean;
  auth: ConnectorAuthConfig;
  secrets?: ConnectorSecretsInput;
  headers?: ConnectorHeaderInput[];
};

/**
 * `PATCH /api/workspaces/:workspace/connectors/:id`: what changes. `headers`
 * replaces the custom headers (a header without a value keeps its stored
 * one). `disabledTools` replaces the tools an admin turned off.
 */
export type ConnectorUpdateRequest = Partial<ConnectorCreateRequest> & { disabledTools?: string[] };

/** `POST …/connectors/:id/connect`: where to send the browser (the server's sign-in page). */
export type ConnectorConnectResponse = { authorizationUrl: string };

/** Limits on what an admin writes. */
export const CONNECTOR_LIMITS = {
  connectorsPerWorkspace: 50,
  nameMax: 60,
  slugMax: 20,
  urlMax: 2_000,
  descriptionMax: 2_000,
  headers: 20,
  headerNameMax: 100,
  /** A secret, a header's value. */
  secretMax: 8_000,
  /** OAuth fields: a client ID, a scope, a token URL. */
  oauthFieldMax: 2_000,
  disabledTools: 2_000,
} as const;

/** A connector's slug: lowercase letters and digits, words joined by single underscores. */
export const CONNECTOR_SLUG = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** A header name (RFC 9110 token). */
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** A slug for a connector's name: "Linear (prod)" → `linear_prod`. */
export function connectorSlugFrom(name: string): string {
  const words = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const slug = (/^[a-z]/.test(words) ? words : `mcp_${words}`).slice(0, CONNECTOR_LIMITS.slugMax).replace(/_+$/, "");
  return CONNECTOR_SLUG.test(slug) ? slug : "connector";
}

/**
 * The longest tool name a connector tool gets: Claude and OpenAI take 64
 * characters, and runtimes prefix platform tools (`mcp__apex__`).
 */
export const MAX_CONNECTOR_TOOL_NAME = 52;

/** Separates a connector's slug from its tool's name; no platform tool has it. */
export const CONNECTOR_TOOL_SEPARATOR = "__";

/** Whether a platform tool name is a connector's tool (`<slug>__<tool>`). */
export const isConnectorToolName = (name: string) => name.includes(CONNECTOR_TOOL_SEPARATOR);

/** The connector slug of a connector tool's name, or null when it isn't one. */
export function connectorSlugOf(name: string): string | null {
  const at = name.indexOf(CONNECTOR_TOOL_SEPARATOR);
  return at > 0 ? name.slice(0, at) : null;
}

/** FNV-1a, six hex digits: a short, stable suffix that tells long or clashing names apart. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0").slice(0, 6);
}

/**
 * The platform tool names of a connector's tools, in the server's order:
 * `<slug>__<tool>`, lowercase, every other character an underscore, at most
 * `MAX_CONNECTOR_TOOL_NAME` characters. A name cut short or clashing with an
 * earlier one ends in a hash of the server's own name, so names stay stable
 * as long as the server's are.
 */
export function connectorToolNames(slug: string, tools: readonly string[]): Map<string, string> {
  const prefix = `${slug}${CONNECTOR_TOOL_SEPARATOR}`;
  const room = Math.max(8, MAX_CONNECTOR_TOOL_NAME - prefix.length);
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const tool of tools) {
    if (names.has(tool)) continue;
    const base =
      tool
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || "tool";
    const hashed = (extra = "") => `${base.slice(0, room - 7).replace(/_+$/, "")}_${shortHash(tool + extra)}`;
    let name = `${prefix}${base.length <= room ? base : hashed()}`;
    for (let attempt = 1; taken.has(name); attempt++) name = `${prefix}${hashed(attempt > 1 ? `#${attempt}` : "")}`;
    taken.add(name);
    names.set(tool, name);
  }
  return names;
}

/** `list_connector_tools`: a connector's tools with their input schemas. */
export type ListConnectorToolsInput = {
  /** The connector's slug or name. */
  connector: string;
  /** Words to look for in the tools' names and descriptions. */
  query?: string;
};

/** `call_connector_tool`: any tool of a connector, by the server's own name. */
export type CallConnectorToolInput = {
  connector: string;
  tool: string;
  arguments?: Record<string, unknown>;
};
