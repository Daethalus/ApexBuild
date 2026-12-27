// Where the runtime catalog's model lists come from. No dependencies: safe to
// import from the browser, the backend and the runner.
import type { RuntimeInfo } from "./agents.ts";

/** A runtime of the catalog, with where its model list comes from. */
export type RuntimeAvailability = RuntimeInfo & {
  /**
   * - `workers`: reported by a run or a model check in the last few minutes.
   * - `last-report`: no recent report; the last one a runner sent. Runners
   *   report only while they run, so an idle worker leaves this in place.
   * - `built-in`: no runner has reported this runtime; the backend's built-in list.
   */
  source: "workers" | "last-report" | "built-in";
  /** ISO 8601. Newest report for this runtime, unless `source` is `built-in`. */
  reportedAt?: string;
};
