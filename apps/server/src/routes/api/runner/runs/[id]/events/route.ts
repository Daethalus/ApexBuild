import { ingestEvents } from "../../../../../../server/runs.ts";
import { parseRunnerEvent, readRunToken } from "../../../../../../server/runner-protocol.ts";
import { parseRunnerHealth } from "../../../../../../server/run-issues.ts";
import {
  MAX_EVENTS_PER_BATCH,
  type RunnerEvent,
  type RunnerEventsResponse,
} from "@apex/protocol/runner";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Runner API: report progress. Body: `{ events: RunnerEvent[] }`, in seq
 * order. Safe to retry: events at or below the last accepted seq are skipped.
 * Every request also renews the run's lease, so a runner that is busy but
 * has nothing to report sends `heartbeat` events. An optional `health`
 * (`RunnerHealth`) is kept on the run; a malformed one is dropped, never
 * refused.
 *
 * The whole batch is rejected (400) if any event is malformed.
 */
export async function POST(request: Request, ctx: RouteContext<"/api/runner/runs/[id]/events">) {
  const { id } = await ctx.params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const raw = (body as { events?: unknown } | null)?.events;
  if (!Array.isArray(raw) || raw.length > MAX_EVENTS_PER_BATCH) {
    return Response.json(
      { error: `\`events\` must be an array of at most ${MAX_EVENTS_PER_BATCH} events` },
      { status: 400 }
    );
  }
  const events: RunnerEvent[] = [];
  for (const [index, item] of raw.entries()) {
    const event = parseRunnerEvent(item);
    if (!event) {
      return Response.json({ error: `Invalid event at index ${index}` }, { status: 400 });
    }
    events.push(event);
  }
  events.sort((a, b) => a.seq - b.seq);

  const health = parseRunnerHealth((body as { health?: unknown }).health);
  const result = await ingestEvents(id, readRunToken(request), events, health);
  if (result.status !== "ok") {
    return Response.json({ error: "Run not found" }, { status: 404 });
  }
  return Response.json(result.value satisfies RunnerEventsResponse);
}
