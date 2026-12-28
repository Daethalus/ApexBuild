import type { UploadFileResponse } from "@apex/protocol/files";

import { ApiError, refuseDirector, withSession } from "../../../../../server/auth-guard.ts";
import { fileErrorResponse } from "../../../../../server/files/http.ts";
import { uploadRequest, uploadUserFile } from "../../../../../server/files/store.ts";

/**
 * Upload a file to a chat session: the raw body is the content,
 * `?name=` its name and `Content-Type` its type (guessed from the name when
 * missing). The file is attached once a message is sent with its id
 * (`ChatRequest.attachments`); unsent uploads are deleted after 24 hours.
 *
 * 404: no such session. 409: a transcript or a director session. 413: over
 * `ChatOptions.files.maxBytes`. 503: file storage isn't configured.
 */
export const POST = withSession(async (session, request) => {
  refuseDirector(session, "The director doesn't take files.");
  const { id, user, workspaceId } = session;
  if (!workspaceId) throw new ApiError("Session not found", 404);
  try {
    const file = await uploadUserFile(id, { userId: user.id, workspaceId }, uploadRequest(request));
    return Response.json({ file } satisfies UploadFileResponse, { status: 201 });
  } catch (err) {
    return fileErrorResponse(err);
  }
});
