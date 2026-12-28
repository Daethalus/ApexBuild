# @apex/provider-boxlite

Runs each agent in a [BoxLite](https://github.com/boxlite-ai/boxlite) micro-VM.
The design and its reasons are in [docs/runtimes.md](../../docs/runtimes.md) §6;
this is how the package does it.

```
worker process                    helper container (privileged, /dev/kvm)         box (micro-VM)
src/  ── engine exec -i ──►  host/client.ts ─ Unix socket ─ host/daemon.ts ──►  guest/hold.mjs    main command
                                                            └ relay on 127.0.0.1 ◄── guest/launch.mjs ─ runner
```

| Where | What |
| --- | --- |
| `src/protocol.ts` | What worker and helper say to each other. Shared by both |
| `src/provider.ts`, `sandbox.ts`, `images.ts`, `session-data.ts` | The `SandboxProvider` |
| `src/helper.ts`, `request.ts` | The helper's container, and one request to it |
| `src/parts.ts` | **What is needed from provider-container**, behind an interface |
| `host/boxlite.ts` | The only file that imports BoxLite's SDK |
| `host/boxes.ts` | A run's box, from its files to its end |
| `host/images.ts`, `oci.ts` | Images: the engine's export, converted once, pruned |
| `host/session-files.ts` | `/workspace` between runs: compact, restore, delete |
| `host/network.ts`, `cidr.ts`, `relay.ts` | Where a box may connect to |
| `guest/` | Two scripts that run in the box, with the Node that is mounted there |

## Tests

`npm test -w @apex/provider-boxlite` runs the real client and daemon; BoxLite and
the engine are fake, and a "box" is a local process. Linux only.

With `/dev/kvm` and Docker, `tests/real.test.ts` boots real boxes (also as the
GitHub Actions workflow "Runtimes (KVM)"):

```sh
npm run build -w @apex/provider-boxlite
APEX_REAL_KVM=1 npm test -w @apex/provider-boxlite     # APEX_REAL_ENGINE=podman for Podman
```

## Connecting it with provider-container

`createBoxliteProvider` uses `standaloneParts` (`src/parts.ts`), which does without
provider-container. To connect them, write the three members of `ContainerParts`
with provider-container's and pass that in `src/index.ts`. Nothing else changes.

- `helper()`: `args` are the `run` arguments that mount the relay's directory and
  the runtime volume (`--volume <runtime>:/opt/apex:ro`). `relay` is
  `{ socket: "<path in the helper>" }`, or `{ url }` where the relay listens on
  the machine's loopback. `runtime.mounts` is then
  `[{ host: "/opt/apex", guest: "/opt/apex" }]`, with the paths of Node and the
  runner on that volume and the variables for the agents' files.
- `prepareImage()`: provider-container's pull or build. It resolves to the
  engine's name of the image; `release()` is called once the helper has its copy.
- `close()`: closes the relay, if it is this provider's own.

## What the image needs

The helper runs from ApexBuild's image. For the root `Dockerfile`:

```dockerfile
# In `build`, after `npm run build`:
RUN npm run build -w @apex/provider-boxlite

# A stage of its own: BoxLite's addon for the target platform, about 126 MB.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS boxlite
WORKDIR /src
COPY --from=manifests /src ./
ARG TARGETARCH
RUN npm ci --ignore-scripts --no-audit --no-fund --workspace packages/provider-boxlite \
  --os=linux --libc=glibc --cpu="$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64)" \
  && mkdir -p /boxlite/@boxlite-ai \
  && cp -r node_modules/@boxlite-ai/boxlite node_modules/@boxlite-ai/boxlite-linux-* /boxlite/@boxlite-ai/

# In the last stage, with the other large files, before `USER node`:
COPY --from=boxlite /boxlite /app/boxlite/node_modules
COPY --from=build /src/packages/provider-boxlite/dist/host /app/boxlite
RUN cp /usr/bin/tini-static /app/boxlite/guest/init
```

`bubblewrap` (BoxLite's jail) and `tini` are in the image already; `tar`, `du`,
`rm` and `sync` are Debian's own. zstd is Node's. BoxLite brings its kernel and
file system tools in the addon.

## BoxLite 0.18, where it is surprising

- An empty `allowNet` allows everything, and `host:port` or IPv6 rules are refused.
  A box sees the helper's 127.0.0.1 as one address, all ports of it: nothing but
  the relay may listen there.
- Passing any `security` option takes away the defaults of the others.
- When the main command ends the VM is powered off, and it can't be given stdin.
  Hence `hold.mjs` as the main command and `launch.mjs` with `exec`.
- Without cgroups of its own it only warns, and gives no CPU limits
  (`host/cgroup.ts`).
- It never deletes a converted image. `host/images.ts` does, by the name BoxLite
  gives the file. **Check `diskName` when BoxLite is updated.**
- It reports usage to its makers unless `BOXLITE_TELEMETRY=off`.
