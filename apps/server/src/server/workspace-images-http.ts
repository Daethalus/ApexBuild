// The REST side of a workspace's image.
import { GitStoreError } from "./git-store-error.ts";
import { WorkspaceImageError } from "./workspace-images-store.ts";

/** The answer of `work`, with its expected errors as JSON. */
export async function imageResponse(work: Promise<object>): Promise<Response> {
  try {
    return Response.json(await work);
  } catch (error) {
    if (error instanceof WorkspaceImageError || error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
