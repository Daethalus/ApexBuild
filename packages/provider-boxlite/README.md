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
| `src/parts.ts` | What comes from provider-container: ApexBuild's image, the runtime volume, the relay, images |
| `src/proxies.ts` | Says which proxy settings can't work in a box |
| `host/boxlite.ts` | The only file that imports BoxLite's SDK |
| `host/boxes.ts` | A run's box, from its files to its end |
| `host/shared.ts` | All that a box only reads, as one directory |
| `host/images.ts`, `oci.ts` | Images: the engine's export, converted once, pruned |
| `host/session-files.ts` | `/workspace` between runs: compact, restore, delete |
| `host/session-files-command.ts` | The same for provider-container while the sandbox is off, in a container without privileges |
| `host/network.ts`, `cidr.ts` | Where a box may connect to |
| `host/relay.ts` | provider-container's relay filter, on the loopback boxes reach |
| `guest/` | Two scripts that run in the box, with the Node that is mounted there |

## Tests

`npm test -w @apex/provider-boxlite` runs the real client and daemon; BoxLite and
the engine are fake, and a "box" is a local process. Linux only.

With `/dev/kvm` and Docker, `tests/real.test.ts` boots real boxes (also in the
GitHub Actions workflow "Runtimes"):

```sh
npm run build -w @apex/provider-boxlite
APEX_REAL_KVM=1 npm test -w @apex/provider-boxlite     # APEX_REAL_ENGINE=podman for Podman
```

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

# In the last stage, with the other large files:
COPY --from=boxlite /boxlite /app/boxlite/node_modules
COPY --from=build /src/packages/provider-boxlite/dist/host /app/boxlite
RUN cp /usr/bin/tini-static /app/boxlite/guest/init
```

The code expects exactly these places: `/app/boxlite/daemon.js`, `client.js`,
`session-files-command.js` and `package.json`; `guest/hold.mjs`, `launch.mjs` and `init`
below it; the SDK in `/app/boxlite/node_modules/@boxlite-ai`. The rest is what
provider-container needs of the image: `APEX_RUNNER_ENTRY` and the agents' files below `/app`.

`bubblewrap` (BoxLite's jail) and `tini` are in the image already; `tar`, `du`,
`rm` and `sync` are Debian's own. zstd is Node's. BoxLite brings its kernel and
file system tools in the addon.

## BoxLite 0.18, where it is surprising

- An empty `allowNet` allows everything, and `host:port` or IPv6 rules are refused.
  A box sees the helper's 127.0.0.1 as one address, all ports of it: nothing but
  the relay may listen there.
- Passing any `security` option takes away the defaults of the others.
- A box can have two directories. Each is a device with an interrupt line, and on x86 the third
  gets none: "The VM failed to start", with `IrqsExhausted` in the box's `shim.stderr`.
- When the main command ends the VM is powered off, and it can't be given stdin.
  Hence `hold.mjs` as the main command and `launch.mjs` with `exec`.
- Without cgroups of its own it only warns, and gives no CPU limits
  (`host/cgroup.ts`).
- It never deletes a converted image. `host/images.ts` does, by the name BoxLite
  gives the file. **Check `diskName` when BoxLite is updated.**
- It reports usage to its makers unless `BOXLITE_TELEMETRY=off`.
