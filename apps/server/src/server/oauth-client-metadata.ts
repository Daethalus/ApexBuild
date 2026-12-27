// The Client ID Metadata Document (SEP-991, docs/connectors.md §5.4) that
// ApexBuild serves as its OAuth client ID for authorization servers that
// support URL-based client IDs (e.g. ElevenLabs' hosted MCP, which has no
// dynamic client registration). Shared by workspace connectors and Executor:
// one public document names both callbacks, so either sign-in can use it.
//
// The document's own URL is the client_id, so the origin used to build it here
// must match the origin the connect route builds the callback from
// (`appOrigin` / `APEX_PUBLIC_URL`).

/** The callback OAuth servers send the browser back to, on ApexBuild's own origin. */
export const CONNECTOR_CALLBACK_PATH = "/api/connectors/callback";
/** The callback Executor sends the browser back to, on ApexBuild's own origin. */
export const EXECUTOR_CALLBACK_PATH = "/api/executor/callback";
/** Where the public Client ID Metadata Document is served. */
export const CLIENT_METADATA_PATH = "/api/connectors/client-metadata";

export type OAuthClientMetadataDocument = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
};

const baseOf = (origin: string) => origin.replace(/\/+$/, "");

/** The document URL (`client_id`) for an ApexBuild origin. */
export function clientMetadataUrlFor(origin: string): string {
  return `${baseOf(origin)}${CLIENT_METADATA_PATH}`;
}

/** The Client ID Metadata Document served at `clientMetadataUrlFor(origin)`. */
export function clientMetadataDocument(origin: string): OAuthClientMetadataDocument {
  const base = baseOf(origin);
  return {
    client_id: `${base}${CLIENT_METADATA_PATH}`,
    client_name: "ApexBuild",
    redirect_uris: [`${base}${CONNECTOR_CALLBACK_PATH}`, `${base}${EXECUTOR_CALLBACK_PATH}`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/**
 * Whether `clientId` looks like one of ApexBuild's own metadata document URLs
 * (any origin): such a client belongs to the origin it names and must not be
 * reused for another one.
 */
export function isOwnClientMetadataId(clientId: string): boolean {
  try {
    const url = new URL(clientId);
    return url.pathname === CLIENT_METADATA_PATH && !url.search && !url.hash;
  } catch {
    return false;
  }
}
