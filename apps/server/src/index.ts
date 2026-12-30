// The `apexbuild` command. Without an argument it is the server: it prints
// `APEX_READY {"url":"…"}` when it serves, and stops on SIGINT, SIGTERM, the
// IPC message `{ "type": "shutdown" }` or when the process that started it goes
// away. `apexbuild worker` is an external worker instead (`worker-command.ts`), and
// `apexbuild replace-worker` the helper that updates one (`replace-worker.ts`).
import type { RunningServer } from "./start.ts";

const command = process.argv[2];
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

if (command === undefined) {
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
  process.on("message", (message) => {
    if (typeof message === "object" && message !== null && (message as { type?: unknown }).type === "shutdown") {
      void stop();
    }
  });
  process.on("disconnect", () => void stop());
}
// The reader of the output may go first; that must not turn a stop into a crash.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});
process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  void stop(1);
});

async function serve() {
  const { startServer } = await import("./start.ts");
  const started = await startServer();
  // A stop requested meanwhile is waiting for nothing: end this start.
  server = started;
  if (stopRequested) {
    await started.stop();
    process.exit(0);
  }
  console.log(`APEX_READY ${JSON.stringify({ url: started.url })}`);
  // The callback takes the error of a parent that is already gone.
  process.send?.({ type: "ready", url: started.url }, undefined, undefined, () => {});
}

try {
  if (command === "worker") await (await import("./worker-command.ts")).runWorker();
  else if (command === "replace-worker") await (await import("./replace-worker.ts")).replaceWorker(process.argv.slice(3));
  else if (command === undefined) await serve();
  else throw new Error(`Unknown command "${command}". Use no command for the server, or "worker".`);
} catch (err) {
  const what = command === "worker" ? "The worker" : "ApexBuild";
  if (command === "replace-worker") console.error(`The update failed: ${err instanceof Error ? err.message : String(err)}`);
  else console.error(`${what} couldn't start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
