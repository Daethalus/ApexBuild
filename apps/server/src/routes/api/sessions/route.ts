import {
  type AccountSession,
  type AccountSessionsResponse,
  DEFAULT_SESSION_AUTONOMY,
  isSessionAutonomy,
  SESSION_AUTONOMY_LEVELS,
} from "@apex/protocol/sessions";

import { ApiError, jsonBody, requireUser, requireWorkspace, withApi } from "../../../server/auth-guard.ts";
import { createDirectorSession } from "../../../server/director-store.ts";
import { createSession, listAccountSessions } from "../../../server/sessions-store.ts";

/**
 * The caller's chats of every workspace they can open and their director
 * sessions, by last change. `?workspace=` (a slug, an id or `director`) shows
 * one kind only; `?archived=true` the archived ones, last archived first.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const params = new URL(request.url).searchParams;
  const archived = params.get("archived") ?? "false";
  if (archived !== "true" && archived !== "false") {
    throw new ApiError("`archived` must be `true` or `false`", 400);
  }
  const workspace = params.get("workspace");
  const of =
    workspace === null || workspace === "director"
      ? workspace
      : { workspaceId: (await requireWorkspace(workspace)).workspaceId };
  return Response.json({
    sessions: await listAccountSessions(user.id, { archived: archived === "true", ...(of && { of }) }),
  } satisfies AccountSessionsResponse);
});

/** Create an empty session: a chat in a workspace, or a director session. Body: `CreateAccountSessionRequest`. */
export const POST = withApi(async (request: Request) => {
  const user = await requireUser();
  const body = await jsonBody(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("Invalid JSON body", 400);
  const { kind = "chat", workspace, title, autonomy } = body as Record<string, unknown>;
  let session: AccountSession;
  if (kind === "director") {
    if (autonomy !== undefined && !isSessionAutonomy(autonomy)) {
      throw new ApiError(`\`autonomy\` must be one of: ${SESSION_AUTONOMY_LEVELS.join(", ")}`, 400);
    }
    session = await createDirectorSession(user.id, autonomy);
  } else if (kind === "chat") {
    if (typeof workspace !== "string" || !workspace) {
      throw new ApiError("`workspace` must be a workspace's slug or id", 400);
    }
    if (title !== undefined && typeof title !== "string") throw new ApiError("`title` must be a string", 400);
    const access = await requireWorkspace(workspace);
    const { id, name, slug } = access.workspace;
    session = {
      ...(await createSession(title, id, user.id)),
      kind,
      workspace: { id, name, slug },
      autonomy: DEFAULT_SESSION_AUTONOMY,
    };
  } else {
    throw new ApiError("`kind` must be `chat` or `director`", 400);
  }
  return Response.json({ session }, { status: 201 });
});
