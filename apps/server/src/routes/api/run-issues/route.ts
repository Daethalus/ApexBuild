import { requireServerAdmin, withApi } from "../../../server/auth-guard.ts";
import { isUuid } from "../../../server/db/index.ts";
import { listRunIssues } from "../../../server/run-issues.ts";
import type { RunIssue } from "@apex/protocol/run-issues";

/**
 * Run issues, newest first, for investigating why runs
 * failed, were requeued or went silent. Server admins only: the details name
 * workers and carry sandbox consoles from every workspace.
 *
 * Query: `run`, `session`, `workspace`, `kind` filter; `before` (ISO date)
 * pages back; `limit` 1–500, default 100.
 */
export const GET = withApi(async (request: Request) => {
  await requireServerAdmin();
  const url = new URL(request.url);
  const param = (name: string) => url.searchParams.get(name)?.trim() || undefined;
  const sessionId = param("session");
  const workspaceId = param("workspace");
  if ((sessionId && !isUuid(sessionId)) || (workspaceId && !isUuid(workspaceId))) {
    return Response.json({ error: "`session` and `workspace` must be ids." }, { status: 400 });
  }
  const beforeRaw = param("before");
  const before = beforeRaw ? new Date(beforeRaw) : undefined;
  if (before && Number.isNaN(before.getTime())) {
    return Response.json({ error: "`before` must be a date." }, { status: 400 });
  }
  const limit = Number(param("limit") ?? 100);
  const issues = await listRunIssues({
    runId: param("run"),
    sessionId,
    workspaceId,
    kind: param("kind"),
    before,
    limit: Number.isFinite(limit) ? limit : 100,
  });
  return Response.json({ issues } satisfies { issues: RunIssue[] });
});
