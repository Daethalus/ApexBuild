// Answers a worker's report of the session files it keeps (docs/runtimes.md
// §5): reads what the rules in `session-files.ts` need to know. Read-only.
import { sql } from "drizzle-orm";

import type { SandboxIsolation, SessionDataAction, SessionDataItem, SessionDataReport } from "@apex/protocol/dispatch";
import type { SessionDataSettings } from "@apex/protocol/worker-settings";

import { db } from "./db/index.ts";
import { decideSessionFiles, type SessionFacts } from "./session-files.ts";
import { copyKey } from "./worker-report.ts";

type Copy = Pick<SessionDataItem, "sessionId" | "engine" | "isolation">;

type Row = {
  position: number;
  kind: string;
  archived: number;
  active: number;
  merged: number;
  created_at: number;
  finished_at: number | null;
  clean: number | null;
};

/**
 * One row per item of `copies` whose session exists. A report has up to 5000, every
 * minute from each worker, so each part is answered from an index:
 * `runs_session_idx` holds all that is asked of the last runs.
 */
export const sessionFactsQuery = (workerId: string, copies: Copy[]) => sql`
  select reported.key as position, s.kind, s.created_at,
    s.archived_at is not null as archived,
    exists (select 1 from runs a where a.session_id = s.id and a.status in ('queued', 'running'))
      or exists (select 1 from queued_messages q where q.session_id = s.id)
      -- An archived session isn't woken by its subagents' results.
      or s.archived_at is null
        and exists (select 1 from subagents c where c.parent_session_id = s.id and c.delivery = 'pending') as active,
    not exists (
      select 1 from session_repositories p
      where p.session_id = s.id and p.pushed_sha is not null
        and p.pull_request_state is not 'merged' and p.auto_merge_state is not 'merged'
    ) as merged,
    (select r.finished_at from runs r where r.session_id = s.id order by r.created_at desc limit 1) as finished_at,
    (select r."workspace_state" ->> 'clean' from runs r
      where r.session_id = s.id and r.worker_id = ${workerId} and r.isolation is reported.value ->> 'isolation'
        and r.engine is reported.value ->> 'engine'
      order by r.created_at desc limit 1) as clean
  from json_each(${JSON.stringify(copies)}) as reported
  join sessions s on s.id = reported.value ->> 'sessionId'`;

/** By `copyKey`. A session that ran in more than one place has a copy in each, judged by the runs that worked in it. */
export async function loadSessionFacts(workerId: string, copies: Copy[]): Promise<Map<string, SessionFacts>> {
  const rows = copies.length ? await db().all<Row>(sessionFactsQuery(workerId, copies)) : [];
  return new Map(
    rows.map((row) => [
      copyKey(copies[row.position]),
      {
        subagent: row.kind === "subagent",
        archived: !!row.archived,
        active: !!row.active,
        idleSince: row.finished_at ?? row.created_at,
        // Null: the runner didn't say, or none is known to have worked in
        // them. So there may be something.
        clean: row.clean === 1,
        merged: !!row.merged,
      },
    ])
  );
}

export async function answerSessionData(
  workerId: string,
  isolation: SandboxIsolation,
  report: SessionDataReport,
  settings: SessionDataSettings
): Promise<SessionDataAction[]> {
  const items = report.items.map((item) => ({ ...item, isolation: item.isolation ?? isolation }));
  return decideSessionFiles({ ...report, items }, await loadSessionFacts(workerId, items), settings);
}
