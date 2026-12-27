// Loaded into the server with `--import`: records how long each write
// transaction waited for the lock and held it, the time spent per statement
// and the event loop's delay, and writes them to LOAD_PROBE_FILE at exit.
import { writeFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

import { Connection } from "../../src/server/db/connection.ts";
import { Database } from "../../src/server/db/driver.ts";

/** [asked at, waited, held], in ms. */
const transactions: [number, number, number][] = [];
const { transaction } = Database.prototype;
Database.prototype.transaction = async function (this: Database, work, config) {
  if (config && "accessMode" in config && config.accessMode === "read only")
    return transaction.call(this, work, config) as never;
  const askedAt = Date.now();
  const asked = performance.now();
  let began = asked;
  try {
    return (await transaction.call(
      this,
      (tx) => {
        began = performance.now();
        return work(tx);
      },
      config,
    )) as never;
  } finally {
    transactions.push([askedAt, began - asked, performance.now() - began]);
  }
};

const statements = new Map<string, { count: number; ms: number; max: number }>();
// `exec` is begin and commit: a commit may checkpoint the WAL.
for (const method of ["run", "all", "values", "exec"] as const) {
  const original = Connection.prototype[method] as (sql: string, params?: unknown[]) => unknown;
  (Connection.prototype as Record<typeof method, unknown>)[method] = function (
    this: Connection,
    sql: string,
    params?: unknown[],
  ) {
    const started = performance.now();
    try {
      return original.call(this, sql, params);
    } finally {
      const entry = statements.get(sql) ?? { count: 0, ms: 0, max: 0 };
      const took = performance.now() - started;
      entry.count++;
      entry.ms += took;
      entry.max = Math.max(entry.max, took);
      statements.set(sql, entry);
    }
  };
}

const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
process.on("exit", () => {
  const top = [...statements].sort(([, a], [, b]) => b.ms - a.ms).slice(0, 12);
  writeFileSync(
    process.env.LOAD_PROBE_FILE!,
    JSON.stringify({
      transactions,
      statements: top.map(([sql, entry]) => ({ sql, ...entry })),
      loop: { p50: loop.percentile(50) / 1e6, p95: loop.percentile(95) / 1e6, max: loop.max / 1e6 },
    }),
  );
});
