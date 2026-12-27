import { requireUser, withApi } from "../../../server/auth-guard.ts";
import { isUuid } from "../../../server/db/index.ts";
import { listEscalations, type EscalationFilter } from "../../../server/escalations-store.ts";
import type { EscalationStatus, EscalationsResponse } from "@apex/protocol/director";

/** `status` values the landing page asks for; `all` skips the filter. */
const STATUSES: (EscalationStatus | "all")[] = [
  "open",
  "in_progress",
  "resolved",
  "dismissed",
  "all",
];

/**
 * The watchdog escalations of every workspace the caller can open. Newest first; `open` and `in_progress` are the
 * ones that still need someone.
 *
 * Query: `status` (default `open`, or `all`), `workspace` (an id), `limit`
 * (1–200, default 50).
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const url = new URL(request.url);
  const param = (name: string) => url.searchParams.get(name)?.trim() || undefined;

  const status = (param("status") ?? "open") as EscalationStatus | "all";
  if (!STATUSES.includes(status)) {
    return Response.json(
      { error: `\`status\` must be one of ${STATUSES.join(", ")}` },
      { status: 400 }
    );
  }
  const workspaceId = param("workspace");
  if (workspaceId && !isUuid(workspaceId)) {
    return Response.json({ error: "`workspace` must be a workspace id." }, { status: 400 });
  }
  const limit = Number(param("limit") ?? 50);
  if (!Number.isFinite(limit) || limit < 1) {
    return Response.json({ error: "`limit` must be a number of at least 1." }, { status: 400 });
  }

  const filter: EscalationFilter = { status, workspaceId, limit };
  const escalations = await listEscalations(user.id, filter);
  return Response.json({ escalations } satisfies EscalationsResponse);
});
