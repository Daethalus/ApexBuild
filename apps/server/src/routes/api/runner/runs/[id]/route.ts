import { getDiscoveryAssignment, isDiscoveryId } from "../../../../../server/discoveries.ts";
import { getBuildAssignment } from "../../../../../server/builds.ts";
import { getDeployAssignment } from "../../../../../server/deploys.ts";
import { getAssignment } from "../../../../../server/runs.ts";
import { readRunToken } from "../../../../../server/runner-protocol.ts";
import { isBuildId, isDeployId, type RunnerJob } from "@apex/protocol/runner";

/**
 * Runner API: fetch the job — a run's assignment (prompt, history, model), a
 * model check's, a deploy's or a build's. Called once by the runner when it starts.
 * Requires the run/check/deploy's token.
 *
 * 404: unknown id or wrong token. 410: it already ended (e.g. it was
 * cancelled, or the deploy was stopped, while the sandbox was booting); the
 * runner should exit.
 */
export async function GET(request: Request, ctx: RouteContext<"/api/runner/runs/[id]">) {
  const { id } = await ctx.params;
  const token = readRunToken(request);
  const result = isDiscoveryId(id)
    ? await getDiscoveryAssignment(id, token).then((access) =>
        access.status === "ok"
          ? { status: "ok" as const, job: { discovery: access.value } satisfies RunnerJob }
          : access
      )
    : isDeployId(id)
      ? await getDeployAssignment(id, token).then((access) =>
          access.status === "ok"
            ? { status: "ok" as const, job: { deploy: access.value } satisfies RunnerJob }
            : access
        )
      : isBuildId(id)
        ? await getBuildAssignment(id, token).then((access) =>
            access.status === "ok"
              ? { status: "ok" as const, job: { build: access.value } satisfies RunnerJob }
              : access
          )
      : await getAssignment(id, token).then((access) =>
          access.status === "ok"
            ? { status: "ok" as const, job: { assignment: access.value } satisfies RunnerJob }
            : access
        );
  switch (result.status) {
    case "not-found":
      return Response.json({ error: "Run not found" }, { status: 404 });
    case "closed":
      return Response.json({ error: "Run is closed" }, { status: 410 });
    case "ok":
      return Response.json(result.job);
  }
}
