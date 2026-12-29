// What the agent of a run may touch, from what the backend assigned.
import type { Confinement } from "@apex/agent";
import type { RunAssignment } from "@apex/protocol/runner";

/**
 * Only `container` and `vm` are a boundary the agent can't cross, so they give
 * it full permissions; without one, only the user's own decision does
 * (`fullAccess`, which the backend checks). `none`, a missing value (an older
 * backend) and anything this runner doesn't know run the agent guarded, the
 * safe side.
 */
export function confinementFor(job: Partial<Pick<RunAssignment, "isolation" | "fullAccess">>): Confinement {
  if (job.isolation === "container" || job.isolation === "vm") return "sandbox";
  return job.isolation === "none" && job.fullAccess === true ? "sandbox" : "workdir";
}

/** Where the user can lift guarded mode, for the messages of a run that it stops. */
export const GUARDED_ADVICE =
  'Or turn on "Full access to this computer" in Settings → This computer, if you trust your agents with your files.';
