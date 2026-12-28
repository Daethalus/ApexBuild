// Health check for deployments (a container's, a load balancer's): the server
// answers and the database takes a query. No auth, no data.
//
// While the process drains (SIGTERM), it answers 503: the proxy stops sending
// it traffic before it exits.
import { sql } from "drizzle-orm";

import { db } from "../../../server/db/index.ts";
import { isDraining } from "../../../server/lifecycle.ts";

export async function GET() {
  if (isDraining()) {
    return Response.json(
      { ok: false, error: "The server is shutting down." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
  try {
    await db().all(sql`select 1`);
    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false, error: "The database is unavailable." }, { status: 503 });
  }
}
