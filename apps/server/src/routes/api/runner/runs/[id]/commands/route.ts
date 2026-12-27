import { drainingResponse, isDraining, onDrain } from "../../../../../../server/lifecycle.ts";
import { subscribeCommands } from "../../../../../../server/runs.ts";
import { readRunToken } from "../../../../../../server/runner-protocol.ts";
import type { RunnerCommand } from "@apex/protocol/runner";
import type { RouteContext } from "../../../../../../http/route.ts";

const HEARTBEAT_MS = 15_000;

/**
 * Runner API: commands for the run (Server-Sent Events, one `RunnerCommand`
 * JSON per `data:` line). The stream ends when the run ends. A runner that
 * loses the stream reconnects; a cancel it missed is delivered again on
 * connect, and is also flagged on every events response.
 *
 * 404: unknown run or wrong token. 410: the run already ended. 503: this
 * backend is draining — reconnect and the proxy sends the runner elsewhere.
 */
export async function GET(request: Request, ctx: RouteContext<"/api/runner/runs/[id]/commands">) {
  // Draining: the runner reconnects at once and lands on the new container.
  if (isDraining()) return drainingResponse();

  const { id } = await ctx.params;
  const encoder = new TextEncoder();

  // The stream exists before subscribing so a command delivered while
  // subscribing is queued, not lost; it is dropped if the request is refused.
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let open = true;
  let unsubscribe = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let offDrain = () => {};
  const cleanup = () => {
    open = false;
    offDrain();
    clearInterval(heartbeat);
    unsubscribe();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      cleanup();
    },
  });
  const write = (chunk: string) => {
    if (!open) return;
    try {
      controller.enqueue(encoder.encode(chunk));
    } catch {
      cleanup();
    }
  };
  const close = () => {
    if (!open) return;
    cleanup();
    try {
      controller.close();
    } catch {
      // Already closed by the client.
    }
  };

  write(": connected\n\n");
  const result = await subscribeCommands(id, readRunToken(request), {
    onCommand: (command: RunnerCommand) => write(`data: ${JSON.stringify(command)}\n\n`),
    onClose: close,
  });
  if (result.status !== "ok") {
    cleanup();
    return result.status === "closed"
      ? Response.json({ error: "Run is closed" }, { status: 410 })
      : Response.json({ error: "Run not found" }, { status: 404 });
  }
  unsubscribe = result.value;
  if (!open) {
    unsubscribe(); // The run ended while subscribing; the stream is already closed.
  } else {
    heartbeat = setInterval(() => write(": ping\n\n"), HEARTBEAT_MS);
    offDrain = onDrain("a runner command stream", close);
    request.signal.addEventListener("abort", () => cleanup());
  }

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
