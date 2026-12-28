// Contract between the MCP sign-in's routes and its two screens: the consent
// page (`/oauth/authorize`) and Settings → API keys (docs/mcp.md §7).

/** An MCP client signed in to the account with OAuth. */
export type ConnectedApp = {
  /** The client's id, which `DELETE /api/connected-apps/:id` takes. */
  id: string;
  /** What the client calls itself. */
  name: string;
  /** ISO 8601 */
  connectedAt: string;
  /** ISO 8601; null when it hasn't called anything yet. */
  lastUsedAt: string | null;
};

export type ConnectedAppsResponse = {
  /** The MCP endpoint to give a client, or null when OAuth isn't set up. */
  mcpUrl: string | null;
  apps: ConnectedApp[];
};

/** Body of `POST /api/oauth/authorize`: the client's own parameters, and the answer. */
export type AuthorizeDecisionRequest = Record<string, string> & { decision: "allow" | "deny" };

/** Where to send the browser, back to the client. */
export type AuthorizeDecisionResponse = { redirectTo: string };
