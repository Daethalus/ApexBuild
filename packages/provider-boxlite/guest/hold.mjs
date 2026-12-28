// The box's main command: BoxLite powers the VM off when it ends. The runner
// can't be it, because BoxLite gives a main command no stdin for the token.
//
//   node hold.mjs SECONDS
//
// It ends by itself after the run's deadline. Normally the helper is quicker;
// this is for a helper that is stuck.
// Plain JavaScript without dependencies: it runs with the Node that was mounted.
import { writeFileSync } from "node:fs";

try {
  // Last to go when memory runs out: without it the VM is gone, and nobody could say why.
  writeFileSync("/proc/self/oom_score_adj", "-1000");
} catch {
  // Then it is a candidate like the others.
}
// setTimeout takes at most 2^31-1 ms.
setTimeout(() => process.exit(0), Math.min(Number(process.argv[2]) * 1000, 2 ** 31 - 1));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
