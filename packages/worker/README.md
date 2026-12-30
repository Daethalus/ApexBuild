# @apex/worker

The worker loop, as a library. The server starts one in its own process, and `apexbuild worker` starts one on another machine; it claims queued runs from `/api/worker/*` and runs a [runner](../runner/) for each: in containers ([provider-container](../provider-container/)), micro-VMs ([provider-boxlite](../provider-boxlite/)) or as processes ([provider-local](../provider-local/)). Which one, and how many at once, are settings made in the app; the server sends them with the heartbeats' answers. The design is in [docs/runtimes.md](../../docs/runtimes.md).

```ts
import { startWorker } from "@apex/worker";

const worker = await startWorker({
  backendUrl: "http://127.0.0.1:3000",
  token,                      // the bearer token of /api/worker/*; it names the worker
  sandboxRoot: "/data/sandboxes",
  // The bundled runner's .js in a packaged app.
  runnerEntry: fileURLToPath(import.meta.resolve("@apex/runner")),
  denyRead: ["/data"],        // what guarded agents must not read
  apexImage: null,            // APEX_IMAGE: ApexBuild's own image, else it is found
  release: null,              // the version of a released build; null in a checkout
  build: "sha-…",             // the published build this is: the server may update it. Absent: it may not
  log: (...args) => console.log(...args),
  onFatal: (err) => {},       // the server refused this worker; it has stopped
});

await worker.drain(25_000);   // takes no new runs, waits for the current ones, stops
await worker.stop();          // ends the runs, reports them, resolves
```

- `startWorker` doesn't wait for the server: it sends heartbeats until one is answered, makes the provider its settings ask for, and only then claims runs. It rejects when there is no runner. Settings that can't work here are no error: the worker tells the server why, takes no runs, and tries again.
- `stop()` ends every run and reports it. Call it while the server still answers; without an answer it gives up after 5 s. It never rejects.
- It never exits the process, installs no process handlers and reads no settings from the environment. Runners inherit only an allowlist of `env` (default `process.env`): `PATH`, proxy settings, model credentials ([`provider-local/src/env.ts`](../provider-local/src/env.ts)).

## Modules

| File | Part |
| --- | --- |
| `worker.ts` | The loop: claims, runs, heartbeats, drain and stop |
| `settings.ts` | What the server says about this worker, and which changes need a new provider |
| `runtimes.ts` | Makes the provider for the settings, one at a time, and closes the one before after its last run |
| `providers.ts` | The real providers. The container and BoxLite packages load when they are needed |
| `images.ts` | Workspace images: pulls, builds, looks for new commits, deletes |
| `checkout.ts` | The clone an image is built from. Nothing in it runs here, and no token stays in it |
| `image-log.ts` | Sends a build's log, with the token masked |
| `session-files.ts` | Lists what sessions keep, and does what the server answers |
| `repositories.ts` | Makes and updates the copies of repositories that clones borrow from, beside the runs |
| `updater.ts` | Becomes the server's build: downloads it, waits for the runs, has the container replaced |
| `left-behind.ts` | The same for an engine that isn't used any more, and deletes the rest of what is there |

A heartbeat is written from memory only, so nothing a provider does can delay it.

## Protocol

| Request | Purpose |
| --- | --- |
| `POST /api/worker/claim` | Long-poll for queued runs; returns a fresh run token per claim |
| `POST /api/worker/heartbeat` | Every 5 s, and soon after something changed: the worker, its runs, status, images and session files. The answer has the settings, the images to have, and which runs and session files have to go |
| `POST /api/worker/sandboxes/:runId/exited` | A runner couldn't start, or has stopped, with its exit code, signal and output tail |
| `POST /api/worker/sandboxes/:runId/repositories/:id/git` | Access to read a repository for the worker's copy of it, as the run's person |
| `POST /api/worker/images/:id/git` | Access to read the repository an image is built from |
| `POST /api/worker/images/:id/log` | The next piece of an image's log |
| `POST /api/worker/sandboxes/:runId/issues` | The last output of a runner the backend gave up on, read before it is destroyed |

The wire types are in `@apex/protocol/dispatch`. Only an answer marked `X-Apex-Api: 1` is believed; anything else is retried. A marked 401, 403, 409 or 426 is final: the worker ends its runs, stops and calls `onFatal`.

A run is tracked as `creating` before its runner starts, so the next heartbeat lists it. When the worker stops, a run still `creating` is reported with `stage: "create"`, which requeues it, and a running one with `stage: "run"`.
