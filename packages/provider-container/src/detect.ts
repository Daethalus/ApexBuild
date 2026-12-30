// What this machine can do (docs/runtimes.md §2, §3). Called at the start and
// every few minutes, so everything is quick, bounded, and never pulls.
import type { Availability, WorkerCapabilities, WorkerEngine } from "@apex/protocol/worker-settings";
import type { ContainerEngine } from "@apex/provider/engine";
import { randomBytes } from "node:crypto";

import { inspectImage, resolveApexImage, type SelfSources } from "./apex-image.ts";
import { CliEngine, errorText, isPodman } from "./engine.ts";
import { GPU_QUERY, gpuOptions, gpuProblem } from "./gpu.ts";
import { lines, removeContainer, type Log } from "./names.ts";

type Env = Readonly<Record<string, string | undefined>>;

export type Detected = {
  capabilities: WorkerCapabilities;
  /** The engine the setting chooses, when it answers. */
  engine: ContainerEngine | null;
  /** ApexBuild's image, for `EngineProviderOptions.apexImage`. It may still have to be pulled. */
  apexImage: string;
  /** What gave no answer in time: it may work, on a machine that is busy. Absent: nothing. */
  slow?: ("docker" | "podman" | "sandbox" | "gpu")[];
};

export type DetectOptions = {
  engine: WorkerEngine;
  /** `APEX_IMAGE`. */
  apexImage: string | null;
  /** The version of a released build; null in a checkout. */
  release: string | null;
  env: Env;
  log: Log;
};

/** An engine's client finds a daemon that doesn't answer within this, or it counts as down. */
const ASK_TIMEOUT_MS = 10_000;
/** A container that starts, uses a device and ends. A GPU that sleeps takes seconds. */
const TRY_TIMEOUT_MS = 30_000;

/** Makes the engine clients. Replaced by tests. */
export type MakeEngine = (options: ConstructorParameters<typeof CliEngine>[0]) => ContainerEngine;
export type DetectInternals = { make?: MakeEngine; platform?: string; self?: SelfSources };

type Found = { engine: ContainerEngine | null; availability: Availability; info?: DockerInfo; slow?: boolean };

type DockerVersion = {
  Server?: { Version?: string; Platform?: { Name?: string }; Components?: { Name?: string; Version?: string }[] | null } | null;
};
type DockerInfo = {
  OSType?: string;
  OperatingSystem?: string;
  SecurityOptions?: string[] | null;
  Runtimes?: Record<string, unknown> | null;
  DiscoveredDevices?: { ID?: string }[] | null;
};
type PodmanInfo = {
  host?: { serviceIsRemote?: boolean; security?: { rootless?: boolean } };
  version?: { Version?: string };
};

const no = (reason: string): Availability => ({ available: false, reason: reason.length > 300 ? `${reason.slice(0, 299)}…` : reason });

/** Until ApexBuild's image is here, a container can't try it. */
const NOT_KNOWN: Availability = { ...no("Not known yet: it is tried with ApexBuild's image, which comes with the first use of containers."), unknown: true };

/** It was given up, not refused (`CliEngine.run`). */
const timedOut = (error: unknown): boolean =>
  /didn't finish within/.test(`${errorText(error)}\n${(error as { stderr?: string }).stderr ?? ""}`);

/** Why an engine's client got no answer, and what to do. */
export function engineProblem(name: "docker" | "podman", error: unknown, platform: string = process.platform): string {
  const title = name === "docker" ? "Docker" : "Podman";
  const code = (error as { code?: unknown }).code;
  const text = `${errorText(error)}\n${(error as { stderr?: string }).stderr ?? ""}`;
  if (code === 127) return `${title} isn't installed: there is no ${name} command.`;
  if (/permission denied/i.test(text)) {
    return name === "docker"
      ? "This user may not use Docker. Add it to the docker group (sudo usermod -aG docker <user>) and sign in again, or give the worker's container access to the socket's group."
      : `Podman was denied access: ${errorText(error)}`;
  }
  if (timedOut(error)) return `${title} doesn't answer. Restart it.`;
  if (/cannot connect|failed to connect|is the docker daemon running|connection refused|no such file|cannot find the file/i.test(text)) {
    if (name === "podman") return platform === "linux" ? "Podman's service isn't running." : "Podman's machine isn't running. Start it with podman machine start.";
    return platform === "linux"
      ? "Docker is installed, but its service doesn't answer. Start it (sudo systemctl start docker). If ApexBuild itself runs in a container, that one needs Docker's socket."
      : "Docker isn't running. Start Docker Desktop.";
  }
  return `${title} doesn't work: ${errorText(error)}`;
}

/** Older ones lack options that builds need. */
function podmanTooOld(version: string): Availability | null {
  const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10));
  return major < 4 || (major === 4 && minor < 9) ? no(`Podman ${version} is too old. ApexBuild needs 4.9 or newer.`) : null;
}

async function findDocker(make: MakeEngine, env: Env, platform: string): Promise<Found> {
  const probe = make({ name: "docker", env });
  let version: DockerVersion;
  let info: DockerInfo;
  try {
    version = JSON.parse((await probe.run(["version", "--format", "{{json .}}"], { timeoutMs: ASK_TIMEOUT_MS })).stdout) as DockerVersion;
    // The `docker` command of the package podman-docker is Podman itself.
    if (!version.Server) return { engine: null, availability: no("The docker command here is Podman's. Choose Podman.") };
    info = JSON.parse((await probe.run(["info", "--format", "{{json .}}"], { timeoutMs: ASK_TIMEOUT_MS })).stdout) as DockerInfo;
  } catch (error) {
    return { engine: null, availability: no(engineProblem("docker", error, platform)), slow: timedOut(error) };
  }
  if (info.OSType && info.OSType !== "linux") {
    return { engine: null, availability: no("Docker runs Windows containers. Switch Docker Desktop to Linux containers.") };
  }
  const podman = version.Server.Components?.find((component) => /podman/i.test(component.Name ?? ""));
  const number = podman?.Version ?? version.Server.Version ?? "";
  const tooOld = podman && podmanTooOld(number);
  if (tooOld) return { engine: null, availability: tooOld };
  return {
    engine: make({
      name: "docker",
      env,
      version: number,
      rootless: info.SecurityOptions?.some((option) => option.includes("rootless")) ?? false,
      server: podman ? "podman" : "docker",
      desktop: platform !== "linux" || /docker desktop/i.test(`${info.OperatingSystem} ${version.Server.Platform?.Name}`),
    }),
    availability: { available: true, detail: podman ? `Podman ${number}, through its Docker socket` : number },
    info,
  };
}

async function findPodman(make: MakeEngine, env: Env, platform: string): Promise<Found> {
  try {
    const { stdout } = await make({ name: "podman", env }).run(["info", "--format", "json"], { timeoutMs: ASK_TIMEOUT_MS });
    const info = JSON.parse(stdout) as PodmanInfo;
    const version = info.version?.Version ?? "";
    if (!version) throw new Error("it didn't say its version.");
    const tooOld = podmanTooOld(version);
    if (tooOld) return { engine: null, availability: tooOld };
    return {
      engine: make({
        name: "podman",
        env,
        version,
        rootless: info.host?.security?.rootless ?? false,
        desktop: platform !== "linux" || info.host?.serviceIsRemote === true,
      }),
      availability: { available: true, detail: version },
    };
  } catch (error) {
    return { engine: null, availability: no(engineProblem("podman", error, platform)), slow: timedOut(error) };
  }
}

/** Run something small in ApexBuild's image, with a device. No labels: nobody knows the worker yet. */
async function tryDevice(engine: ContainerEngine, image: string, options: string[], entrypoint: string, args: string[]): Promise<string> {
  const name = `apex-detect-${randomBytes(4).toString("hex")}`;
  try {
    const { stdout } = await engine.run(
      ["run", "--rm", "--pull", "never", "--name", name, "--network", "none", "--no-healthcheck", "--user", "0:0", ...options, "--entrypoint", entrypoint, image, ...args],
      { timeoutMs: TRY_TIMEOUT_MS }
    );
    return stdout;
  } catch (error) {
    await removeContainer(engine, name).catch(() => {});
    throw error;
  }
}

async function findSandbox(engine: ContainerEngine, image: string | null, slow: () => void): Promise<Availability> {
  if (!image) return NOT_KNOWN;
  try {
    await tryDevice(engine, image, ["--device", "/dev/kvm"], "/bin/sh", ["-c", "exec 3<>/dev/kvm"]);
    return { available: true };
  } catch (error) {
    if (timedOut(error)) slow();
    const text = `${errorText(error)}\n${(error as { stderr?: string }).stderr ?? ""}`;
    if (/permission denied|operation not permitted/i.test(text)) {
      // A user's groups don't count in a rootless engine's containers.
      return no(
        engine.rootless
          ? "Containers may not open /dev/kvm. The engine runs without root, so its user needs access of its own: sudo setfacl -m u:<user>:rw /dev/kvm, again after each restart of the machine."
          : "Containers may not open /dev/kvm. A security module on the machine may be in the way."
      );
    }
    if (/\/dev\/kvm/.test(text)) {
      return no(
        engine.desktop
          ? "There is no /dev/kvm in the engine's virtual machine. On Windows, use WSL 2 with nested virtualization; on a Mac there is none."
          : "This machine has no /dev/kvm. Turn on virtualization in its firmware, or nested virtualization when it is a virtual machine."
      );
    }
    return no(`A container couldn't try /dev/kvm: ${errorText(error)}`);
  }
}

async function findGpu(engine: ContainerEngine, image: string | null, info: DockerInfo | undefined, slow: () => void): Promise<Availability> {
  if (!image) {
    // Docker reports some of it. Its silence means nothing: the toolkit works
    // without being listed.
    const listed = "nvidia" in (info?.Runtimes ?? {}) || info?.DiscoveredDevices?.some((device) => device.ID?.startsWith("nvidia.com/gpu"));
    return listed
      ? { available: true, detail: "NVIDIA's toolkit is there. Not tried yet." }
      : NOT_KNOWN;
  }
  try {
    const names = lines(await tryDevice(engine, image, gpuOptions(engine), "nvidia-smi", GPU_QUERY));
    if (!names.length) return no("The NVIDIA driver answers, but knows no GPU.");
    const counts = new Map<string, number>();
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
    return { available: true, detail: [...counts].map(([name, count]) => (count > 1 ? `${count} × ${name}` : name)).join(", ") };
  } catch (error) {
    if (timedOut(error)) slow();
    return no(gpuProblem(engine, error));
  }
}

/** What this machine can do. Never rejects. */
export async function detect(options: DetectOptions, internals: DetectInternals = {}): Promise<Detected> {
  const make = internals.make ?? ((engineOptions) => new CliEngine(engineOptions));
  const platform = internals.platform ?? process.platform;
  const base = { platform, arch: process.arch };
  try {
    const [docker, podman] = await Promise.all([findDocker(make, options.env, platform), findPodman(make, options.env, platform)]);
    // Podman chosen, and only its Docker-compatible socket is here: that is Podman.
    if (!podman.engine && docker.engine && isPodman(docker.engine)) {
      podman.engine = docker.engine;
      podman.availability = { ...docker.availability };
    }
    const chosen = options.engine === "auto" ? (docker.engine ? docker : podman) : options.engine === "docker" ? docker : podman;
    const { engine } = chosen;
    const apexImage = await resolveApexImage(engine, {
      override: options.apexImage,
      release: options.release,
      ...(internals.self && { self: internals.self }),
    });
    const missing = no(options.engine === "auto" ? "Needs Docker or Podman." : (chosen.availability.reason ?? "Needs a container engine."));
    let sandbox = missing;
    let gpu = missing;
    const slow: NonNullable<Detected["slow"]> = [...(docker.slow ? ["docker" as const] : []), ...(podman.slow ? ["podman" as const] : [])];
    if (engine) {
      const image = (await inspectImage(engine, apexImage).catch(() => null))?.id ?? null;
      [sandbox, gpu] = await Promise.all([
        findSandbox(engine, image, () => slow.push("sandbox")),
        findGpu(engine, image, chosen.info, () => slow.push("gpu")),
      ]);
    }
    return {
      capabilities: { ...base, docker: docker.availability, podman: podman.availability, sandbox, gpu },
      engine,
      apexImage,
      ...(slow.length && { slow }),
    };
  } catch (error) {
    options.log("Couldn't look at the container engines:", errorText(error));
    const failed = no(`Couldn't check: ${errorText(error)}`);
    const apexImage = await resolveApexImage(null, { override: options.apexImage, release: options.release });
    return { capabilities: { ...base, docker: failed, podman: failed, sandbox: failed, gpu: failed }, engine: null, apexImage };
  }
}
