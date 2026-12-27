import { buildGitAccess } from "../../../../../../../server/builds.ts";
import { deployGitAccess } from "../../../../../../../server/deploys.ts";
import { gitAccessForRun } from "../../../../../../../server/git-store.ts";
import { parseGitAccessRequest, readRunToken } from "../../../../../../../server/runner-protocol.ts";
import { authorize, isActive } from "../../../../../../../server/runs.ts";
import { isBuildId, isDeployId } from "@apex/protocol/runner";

/**
 * Runner API: the URL and a token for one network git operation. The runner
 * asks before every clone, fetch and push and keeps nothing between them.
 *
 * A deploy or build id gets the same answers: 404 unknown or wrong token, 410 once it
 * ended. Only a problem the runner should report (a write request, an
 * unknown repository) is 200 with `ok: false`.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/runner/runs/[id]/git/access">
) {
  const { id } = await ctx.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const input = parseGitAccessRequest(body);
  if (!input) {
    return Response.json(
      { error: "Body must be { repository: string, access: \"read\" | \"write\" }." },
      { status: 400 }
    );
  }
  const token = readRunToken(request);
  if (isDeployId(id)) {
    const access = await deployGitAccess(id, token, input);
    if (access.status === "not-found") {
      return Response.json({ error: "Deploy not found" }, { status: 404 });
    }
    if (access.status === "closed") {
      return Response.json({ error: "Deploy is closed" }, { status: 410 });
    }
    return Response.json(access.value);
  }
  if (isBuildId(id)) {
    const access = await buildGitAccess(id, token, input);
    if (access.status === "not-found") {
      return Response.json({ error: "Build not found" }, { status: 404 });
    }
    if (access.status === "closed") {
      return Response.json({ error: "Build is closed" }, { status: 410 });
    }
    return Response.json(access.value);
  }
  const run = await authorize(null, id, token);
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  if (!isActive(run.status)) return Response.json({ error: "Run is closed" }, { status: 410 });
  return Response.json(await gitAccessForRun(run, input));
}
