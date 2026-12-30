// Import before anything else in a test that starts a server, worker, runner or
// agent runtime: it takes the machine's model credentials and sign-ins out of
// the test's reach. What a test sets afterwards is its own.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MODEL_CREDENTIAL_ENV } from "../packages/protocol/src/model-secrets.ts";

for (const name of MODEL_CREDENTIAL_ENV) delete process.env[name];
// The runtimes keep their sign-ins (~/.claude, ~/.codex, ~/.pi) in the home
// directory or where these say. A runner only inherits the home directory.
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete process.env[name];
const home = mkdtempSync(path.join(tmpdir(), "apex-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.on("exit", () => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // An engine that a test asked may still be at work in it: Podman makes folders there that
    // can't be opened. What stays in the temp folder is no reason to fail tests that passed.
  }
});
