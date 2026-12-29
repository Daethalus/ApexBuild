// The whole server in this process, on a free port, for tests that talk HTTP.
import { cleanups } from "./env.ts";

import { randomUUID } from "node:crypto";

/**
 * Starts the server and returns its address and the worker token. By default
 * it has an admin already and registration is open, so an account a test signs
 * up is an ordinary one; `{ empty: true }` leaves it as a first start does.
 *
 * Its own worker runs agents as processes: test machines have no Docker, which
 * is what `server` mode starts with. `{ runtime: "container" }` leaves it so.
 */
export async function startTestServer({ empty = false, runtime = "local" } = {}) {
  process.env.APEX_PORT ??= "0";
  process.env.APEX_ENABLE_SCRIPTED_RUNTIME ??= "1";
  // Before the start, so the worker has it from its first heartbeat.
  if (runtime === "local") await setBuiltInWorker({ runtime });
  const { startServer } = await import("../../src/start.ts");
  const server = await startServer();
  cleanups.unshift(() => server.stop());
  if (!empty) {
    const { registerUser } = await import("../../src/server/auth-store.ts");
    const { setRegistrationOpen } = await import("../../src/server/registration.ts");
    await registerUser({ email: `admin-${randomUUID()}@example.com`, password: "admin-password-123", name: "Admin" });
    await setRegistrationOpen(true);
  }
  const { workerToken } = await import("../../src/server/worker-token.ts");
  return { baseUrl: server.url, workerToken: workerToken(), stop: () => server.stop() };
}

/** Changes the built-in worker's settings in this process's database (`WorkerSettingsPatch`). */
export async function setBuiltInWorker(patch) {
  const { patchWorkerSettings } = await import("../../src/server/worker-settings-store.ts");
  await patchWorkerSettings("local", patch);
}
