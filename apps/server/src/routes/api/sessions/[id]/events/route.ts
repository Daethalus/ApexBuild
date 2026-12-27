import type { SessionEventEnvelope } from "@apex/protocol/sessions";

import { withSession } from "../../../../../server/auth-guard.ts";
import { subscribe } from "../../../../../server/event-log.ts";
import { drainingResponse, isDraining, onDrain } from "../../../../../server/lifecycle.ts";
import { watch } from "../../../../../server/signals.ts";
import { workspaceRole } from "../../../../../server/workspaces-store.ts";

const HEARTBEAT_MS = 15_000;
const RETRY_MS = 2_000;

function parseSeq(value: string | null) {
  if (value === null || !/^\d+$/.test(value)) return null;
  return Number(value);
}

/**
 * Live event stream for one session (Server-Sent Events).
 *
 * Resumable: replays every event after `Last-Event-ID` (sent automatically by
 * `EventSource` on reconnect) or `?after=<cursor>` (from the session
 * snapshot), then streams new events as they are published.
 *
 * Someone removed from the session's workspace gets `gone` at once. A director
 * session belongs to its owner alone, so nothing takes it from them.
 *
 * Named control events: `reset` (cursor no longer available — reload the
 * snapshot) and `gone` (session deleted, or the user can no longer open its
 * workspace). Both end the stream. If reading
 * the log fails, the stream just ends and `EventSource` reconnects.
 */
export const GET = withSession(async ({ id, kind, user, workspaceId }, request) => {
  // Draining: close the stream now and let the browser reconnect to the new
  // container with `Last-Event-ID` once the proxy has moved it.
  if (isDraining()) return drainingResponse();

  const after =
    parseSeq(request.headers.get("last-event-id")) ??
    parseSeq(new URL(request.url).searchParams.get("after")) ??
    0;

  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      let unsubscribe = () => {};
      let unwatchAccess = () => {};
      // Assigned once `end` exists; `cleanup` unregisters it either way.
      let offDrain = () => {};
      const write = (chunk: string) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };
      const end = (control?: "reset" | "gone") => {
        if (control) write(`event: ${control}\ndata: {}\n\n`);
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      };
      const sendEvent = (event: SessionEventEnvelope) =>
        write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);

      write(`retry: ${RETRY_MS}\n\n`);

      const heartbeat = setInterval(() => write(": ping\n\n"), HEARTBEAT_MS);
      cleanup = () => {
        open = false;
        offDrain();
        clearInterval(heartbeat);
        unsubscribe();
        unwatchAccess();
      };
      // A drain closes this stream; `end` writes nothing extra, so the browser
      // reconnects at once with its cursor.
      offDrain = onDrain("session events", () => end());
      request.signal.addEventListener("abort", () => cleanup());

      // Someone removed from the workspace reads no further. Watched before the
      // check, so a removal since `requireSession` isn't missed.
      const checkAccess = async () => {
        if (!open || kind === "director") return;
        if (!workspaceId || !(await workspaceRole(user.id, workspaceId))) end("gone");
      };
      const follow = async () => {
        unwatchAccess = await watch(`access:${user.id}`, {
          onSignal: () => void checkAccess().catch(() => end()),
        });
        if (!open) unwatchAccess();
        await checkAccess();
        if (!open) return () => {};
        return subscribe(id, after, {
          onEvent: sendEvent,
          onEnd: (reason) => end(reason === "error" ? undefined : reason),
        });
      };
      follow().then(
        (unsub) => {
          unsubscribe = unsub;
          if (!open) unsub(); // Ended (or the client left) while subscribing.
        },
        () => end()
      );
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
});
