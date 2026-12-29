// The helper container's main process. It owns the only BoxLite runtime: one
// process per home directory is all BoxLite allows.
import { accessSync, constants } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { HELPER_CONFIG_ENV, HELPER_COPIES, HELPER_SOCKET, HELPER_VOLUME, type HelperConfig } from "../src/protocol.ts";
import { Boxes } from "./boxes.ts";
import { openBoxlite } from "./boxlite.ts";
import { prepareCgroup } from "./cgroup.ts";
import { messageOf } from "./files.ts";
import { ImageCache } from "./images.ts";
import { buildAllowNet, ownNetworks, RELAY_PORT } from "./network.ts";
import { checkRelay, startRelay } from "./relay.ts";
import { type Services, startDaemon } from "./server.ts";
import { SessionFiles } from "./session-files.ts";

const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);

const config = JSON.parse(process.env[HELPER_CONFIG_ENV] ?? "null") as HelperConfig;
// BoxLite unpacks its own programs below the home directory. In the volume they
// are on one filesystem with the rest, and stay.
process.env.HOME = path.join(HELPER_VOLUME, "home");
// Otherwise BoxLite reports what is run to its makers.
process.env.BOXLITE_TELEMETRY = "off";
process.env.DO_NOT_TRACK = "1";
process.env.RUST_LOG ??= "warn";

const boxliteHome = path.join(HELPER_VOLUME, "boxlite");

async function open(): Promise<Services | { problem: string }> {
  try {
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
  } catch {
    return { problem: "/dev/kvm can't be opened in the sandbox helper. The machine's processor needs virtualization turned on." };
  }
  // Before BoxLite is loaded, which looks at it.
  const noLimits = prepareCgroup();
  if (noLimits) log(`Sandboxes get whole CPUs only: ${noLimits}.`);
  try {
    await mkdir(process.env.HOME!, { recursive: true });
    await mkdir(boxliteHome, { recursive: true });
    const boxlite = await openBoxlite(boxliteHome);
    await boxlite.removeAll();
    const boxes = new Boxes({
      boxlite,
      runtime: config.runtime,
      allowNet: buildAllowNet([...ownNetworks(), ...config.deny]),
      guestDirectory: path.join(path.dirname(fileURLToPath(import.meta.url)), "guest"),
      copiesDirectory: HELPER_COPIES,
      cpuLimits: !noLimits,
      log,
    });
    await startRelay(config.relay, RELAY_PORT, log);
    return {
      boxes,
      sessions: await SessionFiles.open(path.join(HELPER_VOLUME, "sessions"), log),
      images: await ImageCache.open({
        root: path.join(HELPER_VOLUME, "images"),
        boxliteHome,
        tryOut: (directory, signal) => boxes.probe(directory, signal),
        log,
      }),
    };
  } catch (error) {
    return { problem: `BoxLite can't run in the sandbox helper: ${messageOf(error)}` };
  }
}

const services = await open();
if ("problem" in services) log(services.problem);
await startDaemon({
  socketPath: HELPER_SOCKET,
  services,
  check: async () => {
    const problem = await checkRelay(config.relay);
    return problem && `The sandbox helper can't reach the server through the worker (${problem}).`;
  },
  // Its boxes end with this process, whatever state they are in.
  onAbandoned: () => process.exit(0),
  log,
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    const done = () => process.exit(0);
    setTimeout(done, 15_000).unref();
    if ("boxes" in services) void services.boxes.destroyAll().then(done, done);
    else done();
  });
}
log("Ready.");
