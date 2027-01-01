import {
  type AccountSession,
  type AccountSessionsResponse,
  DEFAULT_SESSION_AUTONOMY,
  isSessionAutonomy,
  RECENT_SESSION_ORDERS,
  SESSION_AUTONOMY_LEVELS,
  SESSION_STATUSES,
} from "@apex/protocol/sessions";

import { ApiError, jsonBody, requireUser, requireWorkspace, withApi } from "../../../server/auth-guard.ts";
import { createDirectorSession } from "../../../server/director-store.ts";
import {
  type AccountSessionFilter,
  countAccountSessions,
  createSession,
  listAccountSessions,
  listSidebarSessions,
} from "../../../server/sessions-store.ts";

/** A query parameter that is a whole number from 1; `undefined` when left out. */
function wholeNumber(params: URLSearchParams, name: string): number | undefined {
  const value = params.get(name);
  if (value === null) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) throw new ApiError(`\`${name}\` must be a whole number from 1`, 400);
  return Number(value);
}

/** A query parameter that is one of `values`; `undefined` when left out. */
function oneOf<T extends string>(params: URLSearchParams, name: string, values: readonly T[]): T | undefined {
  const value = params.get(name);
  if (value === null) return undefined;
  const found = values.find((allowed) => allowed === value);
  if (!found) throw new ApiError(`\`${name}\` must be one of: ${values.join(", ")}`, 400);
  return found;
}

/**
 * The caller's chats of every workspace they can open and their director
 * sessions, by last change. `?workspace=` (a slug, an id or `director`) shows
 * one kind only; `?archived=true` the archived ones, last archived first;
 * `?limit=` the first ones, with the `total`. `?recent=` is the sidebar's list
 * instead, whose recent ones `RecentSessionsQuery` narrows: see
 * `listSidebarSessions`.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const params = new URL(request.url).searchParams;
  const workspace = params.get("workspace");
  const of =
    workspace === null || workspace === "director"
      ? workspace
      : { workspaceId: (await requireWorkspace(workspace)).workspaceId };
  const recent = wholeNumber(params, "recent");
  if (recent !== undefined) {
    return Response.json({
      sessions: await listSidebarSessions(user.id, {
        recent,
        open: params.get("open") ?? undefined,
        ...(of && { of }),
        status: oneOf(params, "status", SESSION_STATUSES),
        days: wholeNumber(params, "days"),
        sort: oneOf(params, "sort", RECENT_SESSION_ORDERS),
      }),
    } satisfies AccountSessionsResponse);
  }
  const limit = wholeNumber(params, "limit");
  const archived = params.get("archived") ?? "false";
  if (archived !== "true" && archived !== "false") {
    throw new ApiError("`archived` must be `true` or `false`", 400);
  }
  const filter: AccountSessionFilter = { archived: archived === "true", ...(of && { of }) };
  return Response.json({
    sessions: await listAccountSessions(user.id, { ...filter, limit }),
    ...(limit !== undefined && { total: await countAccountSessions(user.id, filter) }),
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
