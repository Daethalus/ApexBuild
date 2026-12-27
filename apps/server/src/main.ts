// The `apexbuild` server command. Prints `APEX_READY {"url":"…"}` when it
// serves, stops on SIGINT, SIGTERM, the IPC message `{ "type": "shutdown" }`
// or when the process that started it goes away.
import { startServer, type RunningServer } from "./start.ts";

let server: RunningServer | null = null;
let stopRequested = false;

async function stop(code = 0) {
  if (stopRequested) return;
  stopRequested = true;
  try {
    await server?.stop();
  } catch (err) {
    console.error("[shutdown] Stopping failed:", err);
    code = 1;
  }
  process.exit(code);
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
process.on("message", (message) => {
  if (typeof message === "object" && message !== null && (message as { type?: unknown }).type === "shutdown") {
    void stop();
  }
});
process.on("disconnect", () => void stop());
process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  void stop(1);
});

try {
  const started = await startServer();
  // A stop requested meanwhile is waiting for nothing: end this start.
  server = started;
  if (stopRequested) {
    await started.stop();
    process.exit(0);
  }
  console.log(`APEX_READY ${JSON.stringify({ url: started.url })}`);
  process.send?.({ type: "ready", url: started.url });
} catch (err) {
  console.error(`ApexBuild couldn't start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
