// Import first in every test: a fresh data directory, and none of the
// machine's own configuration or model credentials.
import "../../../../scripts/test-env.ts";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";

// A shorter queue timeout may be given, to run the tests that wait for it.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("APEX_") && name !== "APEX_QUEUE_TIMEOUT_MS") delete process.env[name];
}

export const dataDir = mkdtempSync(path.join(tmpdir(), "apexbuild-test-"));
process.env.APEX_DATA_DIR = dataDir;
process.env.APEX_WORKER_SLOTS = "0";
// No built-in worker: tests claim the runs themselves.
process.env.APEX_RUNNER_ENTRY = path.join(dataDir, "no-runner.js");

/** Runs before the database closes, e.g. to stop a server. */
export const cleanups: (() => unknown)[] = [];

after(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  const { closeDb } = await import("../../src/server/db/index.ts");
  await closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});
