# @apex/worker

The worker loop, as a library. The server starts one in its own process, and `apexbuild worker` starts one on another machine; it claims queued runs from `/api/worker/*` and starts a [runner](../runner/) process for each with [the local provider](../provider-local/).

```ts
import { startWorker } from "@apex/worker";

const worker = await startWorker({
  backendUrl: "http://127.0.0.1:3000",
  token,                      // the bearer token of /api/worker/*; it names the worker
  owner: "local",             // the folder in sandboxRoot for its runs
  slots: 4,                   // 1–32
  sandboxRoot: "/data/sandboxes",
  // The bundled runner's .js in a packaged app.
  runnerEntry: fileURLToPath(import.meta.resolve("@apex/runner")),
  denyRead: ["/data"],        // what agents must not read
  log: (...args) => console.log(...args),
  onFatal: (err) => {},       // the server refused this worker; it has stopped
});

await worker.drain(25_000);   // takes no new runs, waits for the current ones, stops
await worker.stop();          // ends the runs, reports them, resolves
```

- `startWorker` doesn't wait for the server: it sends heartbeats until one is answered and only then claims runs. It rejects when the options can't work.
- `stop()` ends every run and reports it. Call it while the server still answers; without an answer it gives up after 5 s. It never rejects.
- It never exits the process, installs no process handlers and reads no settings from the environment. Runners inherit only an allowlist of `env` (default `process.env`): `PATH`, proxy settings, model credentials ([`provider-local/src/env.ts`](../provider-local/src/env.ts)).

## Protocol

| Request | Purpose |
| --- | --- |
| `POST /api/worker/claim` | Long-poll for queued runs; returns a fresh run token per claim |
| `POST /api/worker/heartbeat` | Every 5 s: the worker and its runs; the response names the ones to destroy |
| `POST /api/worker/sandboxes/:runId/exited` | A runner couldn't start, or has stopped, with its exit code, signal and output tail |
| `POST /api/worker/sandboxes/:runId/issues` | The last output of a runner the backend gave up on, read before it is destroyed |

The wire types are in `@apex/protocol/dispatch`. Only an answer marked `X-Apex-Api: 1` is believed; anything else is retried. A marked 401, 403, 409 or 426 is final: the worker ends its runs, stops and calls `onFatal`.

A run is tracked as `creating` before its runner starts, so the next heartbeat lists it. When the worker stops, a run still `creating` is reported with `stage: "create"`, which requeues it, and a running one with `stage: "run"`.
