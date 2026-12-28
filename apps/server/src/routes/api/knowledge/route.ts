import type { DashboardKnowledgeResponse } from "@apex/protocol/knowledge";

import { requireUser, withApi } from "../../../server/auth-guard.ts";
import { listDashboardKnowledge } from "../../../server/knowledge/store.ts";

/**
 * The account dashboard's knowledge directory: every article the signed-in
 * user may see, split into director knowledge and manager / worker knowledge. Scoped to the workspaces they belong to.
 */
export const GET = withApi(async () => {
  const user = await requireUser();
  const body: DashboardKnowledgeResponse = await listDashboardKnowledge(user.id);
  return Response.json(body);
});
