# @apex/provider-container

Runs each run in a Docker or Podman container of its own, on the workspace's image. The default runtime. The design is in [docs/runtimes.md](../../docs/runtimes.md), §2 to §5; this page is for working on the package.

```ts
import { createContainerProvider, detect } from "@apex/provider-container";

const { capabilities, engine, apexImage } = await detect({ engine: "auto", apexImage: null, release: null, env, log });
const provider = await createContainerProvider({ engine, installId, workerId, apexImage, settings, backendUrl, env, log });
```

`detect` never rejects and never pulls. `createContainerProvider` may take minutes the first time (it pulls), and rejects with a message for a person.

| Part | |
| --- | --- |
| `engine.ts` | The only code that starts `docker` or `podman` |
| `detect.ts`, `gpu.ts` | What the machine can do, and why not |
| `apex-image.ts` | Which image is ApexBuild's; the worker's own container |
| `runtime-volume.ts` | Node, the runner and the agent runtimes in a read-only volume |
| `relay.ts` | How runs reach the server: `/run/apex/relay.sock` in every container |
| `guest/tunnel.mjs` | The relay's connections over the helper's stdin and stdout, for Podman's virtual machine. The worker imports it too |
| `relay-server.ts` | What the relay lets through. BoxLite's helper bundles it too, so it imports nothing else |
| `provider.ts`, `container.ts` | Setting up, and one run's container |
| `images.ts`, `default-image.ts` | Workspace images, and the default one |
| `sandbox-volumes.ts` | What sandboxes keep: who may use it now, and looking after it without BoxLite |
| `session-data.ts` | Session files; the table at its top says what counts after a crash |
| `repository-copies.ts` | Copies of repositories that clones borrow from, for containers and for sandboxes. `guest/copies.mjs` does the work: nothing in it may ever prune |
| `self-update.ts`, `replacement.ts` | A worker's own container becomes one of another build (docs/architecture.md §5.10) |
| `guest/` | What runs in containers. `npm run guest` embeds it in `src/guest-files.ts` after a change |

## What an image must have

Linux with glibc 2.28 or newer and libstdc++, for the machine's processor; `/bin/sh`; git 2.31 or newer. It is checked when the image is prepared. Node and CA certificates aren't needed. Base images aren't refreshed by a build when the machine has them already, so that images that exist only there can be built on.

Runs go as root with `HOME=/root` and work in `/workspace`; what an image has there is hidden by the session's files.

## Trying it

```sh
npm run image                                               # builds apexbuild:dev
npm test -w @apex/provider-container                        # a fake engine; needs none
APEX_REAL_ENGINE=docker npm test -w @apex/provider-container   # or podman; APEX_REAL_GPU=1 with a GPU
```

Everything a worker makes is named `apex-<hash>-…` and has the labels `build.apex.install` and `build.apex.worker`. To delete all of it: `docker ps -aq --filter label=build.apex.install | xargs docker rm -f`, and the same with `docker volume ls` and `docker volume rm`.

The engine's build cache isn't ApexBuild's to prune; how to limit it is in docs/runtimes.md §3.

Podman needs its package `catatonit` (the init in a container).
