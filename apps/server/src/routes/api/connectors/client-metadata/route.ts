import { appOrigin } from "../../../../server/oauth.ts";
import { clientMetadataDocument } from "../../../../server/oauth-client-metadata.ts";

/**
 * The Client ID Metadata Document (SEP-991, docs/connectors.md §5.4): public
 * and unauthenticated, because an OAuth authorization server fetches it to
 * check ApexBuild's callbacks. `client_id` is this document's own URL, built
 * from the same public origin the connect routes use.
 */
export async function GET(request: Request) {
  return Response.json(clientMetadataDocument(appOrigin(request)), {
    headers: { "Cache-Control": "public, max-age=300" },
  });
}
