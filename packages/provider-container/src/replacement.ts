// `create` options for a container like another one, but of a newer image: what
// somebody chose when they started a worker's container, read back from what the
// engine says about it. What the old image set itself is left out, so the new
// image's own values hold. Docker and Podman both list their defaults as if they
// had been chosen, each in its own way.
//
// A setting this can't carry over is an error, not a silent loss. It is found
// before the worker is stopped.

export type ContainerDetails = {
  Id: string;
  Name: string;
  Image: string;
  RestartCount?: number;
  State?: { Status?: string; Running?: boolean; ExitCode?: number };
  Config: {
    Hostname?: string;
    Domainname?: string;
    User?: string;
    Env?: string[] | null;
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    Labels?: Record<string, string> | null;
    WorkingDir?: string;
    StopTimeout?: number | null;
    Healthcheck?: { Test?: string[] | null } | null;
  };
  HostConfig: {
    NetworkMode?: string;
    RestartPolicy?: { Name?: string; MaximumRetryCount?: number } | null;
    AutoRemove?: boolean;
    Privileged?: boolean;
    ReadonlyRootfs?: boolean;
    PublishAllPorts?: boolean;
    Init?: boolean | null;
    CapAdd?: string[] | null;
    CapDrop?: string[] | null;
    SecurityOpt?: string[] | null;
    ExtraHosts?: string[] | null;
    Dns?: string[] | null;
    DnsOptions?: string[] | null;
    DnsSearch?: string[] | null;
    GroupAdd?: string[] | null;
    UsernsMode?: string;
    PidMode?: string;
    IpcMode?: string;
    UTSMode?: string;
    CgroupnsMode?: string;
    CgroupParent?: string;
    Memory?: number;
    MemorySwap?: number;
    MemoryReservation?: number;
    NanoCpus?: number;
    CpuShares?: number;
    CpusetCpus?: string;
    OomScoreAdj?: number;
    LogConfig?: { Type?: string; Config?: Record<string, string> | null } | null;
    PortBindings?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null;
    Devices?: { PathOnHost?: string; PathInContainer?: string; CgroupPermissions?: string }[] | null;
    DeviceRequests?: unknown[] | null;
    VolumesFrom?: string[] | null;
    Links?: string[] | null;
    Tmpfs?: Record<string, string> | null;
    Sysctls?: Record<string, string> | null;
  };
  Mounts?: { Type?: string; Name?: string; Source?: string; Destination: string; Mode?: string; RW?: boolean; Propagation?: string }[] | null;
  NetworkSettings?: {
    Networks?: Record<string, { Aliases?: string[] | null; IPAMConfig?: { IPv4Address?: string; IPv6Address?: string } | null } | null> | null;
  };
};

/** What an image sets itself. */
export type ImageDetails = {
  Id: string;
  RepoTags?: string[] | null;
  Config?: Pick<ContainerDetails["Config"], "User" | "Env" | "Cmd" | "Entrypoint" | "Labels" | "WorkingDir" | "Healthcheck"> | null;
};

export type Replacement = {
  /** For `create`, before the image. The environment comes through `envFile`: a command line can be read by others. */
  options: string[];
  /** For `--env-file`. */
  envFile: string;
  /** After the image. */
  command: string[];
  /** Networks it is in besides the one it is created with. */
  networks: string[];
};

/** The engine's own network, by the names both engines and rootless ones have for it. */
const DEFAULT_NETWORK = /^(|default|bridge|podman|private|pasta|slirp4netns)(:|$)/;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const some = (list: readonly unknown[] | null | undefined) => !!list?.length;
const refuse = (what: string): never => {
  throw new Error(`its container has ${what}, which an update can't carry over. Update this worker by hand.`);
};

/** Throws, with what a person needs to know, when something can't be carried over. */
export function replacementOf(old: ContainerDetails, image: ImageDetails): Replacement {
  const { Config: config, HostConfig: host } = old;
  const from = image.Config ?? {};
  const shortId = old.Id.slice(0, 12);
  const options: string[] = [];
  const add = (name: string, value: string | number | null | undefined | false) => {
    if (value !== undefined && value !== null && value !== false && value !== "") options.push(name, String(value));
  };
  const each = (name: string, values: readonly string[] | null | undefined) => values?.forEach((value) => add(name, value));

  if (host.AutoRemove) refuse("--rm");
  if (some(host.VolumesFrom)) refuse("--volumes-from");
  if (some(host.DeviceRequests)) refuse("--gpus");
  if (some(host.Links)) refuse("--link");
  if (host.PublishAllPorts) refuse("--publish-all");

  // How it starts and stops.
  const { Name: policy, MaximumRetryCount: retries } = host.RestartPolicy ?? {};
  if (policy && policy !== "no") add("--restart", policy === "on-failure" && retries ? `${policy}:${retries}` : policy);
  add("--stop-timeout", config.StopTimeout);
  if (config.Healthcheck && !same(config.Healthcheck, from.Healthcheck)) {
    if (config.Healthcheck.Test?.[0] !== "NONE") refuse("a health check of its own");
    options.push("--no-healthcheck");
  }
  if (host.Init) options.push("--init");

  // Who it is. The engines name a container after its id when nobody chose a name.
  if (config.Hostname && config.Hostname !== shortId && !/^(host|container:)/.test(host.NetworkMode ?? "") && host.UTSMode !== "host") {
    add("--hostname", config.Hostname);
  }
  add("--domainname", config.Domainname);
  if (config.User !== (from.User ?? "")) add("--user", config.User);
  each("--group-add", host.GroupAdd);
  add("--userns", host.UsernsMode);
  if (config.WorkingDir !== (from.WorkingDir ?? "")) add("--workdir", config.WorkingDir);
  for (const [name, value] of Object.entries(config.Labels ?? {})) {
    if (from.Labels?.[name] !== value) add("--label", `${name}=${value}`);
  }

  // What it may do.
  if (host.Privileged) options.push("--privileged");
  if (host.ReadonlyRootfs) options.push("--read-only");
  each("--cap-add", host.CapAdd);
  each("--cap-drop", host.CapDrop);
  each("--security-opt", host.SecurityOpt);
  if (host.PidMode && host.PidMode !== "private") add("--pid", host.PidMode);
  if (host.IpcMode && !/^(private|shareable)$/.test(host.IpcMode)) add("--ipc", host.IpcMode);
  if (host.UTSMode && host.UTSMode !== "private") add("--uts", host.UTSMode);
  if (host.CgroupnsMode === "host") add("--cgroupns", "host");
  add("--cgroup-parent", host.CgroupParent);
  for (const { PathOnHost = "", PathInContainer = "", CgroupPermissions = "rwm" } of host.Devices ?? []) {
    add("--device", `${PathOnHost}:${PathInContainer || PathOnHost}:${CgroupPermissions || "rwm"}`);
  }
  for (const [name, value] of Object.entries(host.Sysctls ?? {})) add("--sysctl", `${name}=${value}`);

  // What it may use. 0 is no limit.
  if (host.Memory) {
    add("--memory", `${host.Memory}b`);
    if (host.MemorySwap) add("--memory-swap", host.MemorySwap === -1 ? "-1" : `${host.MemorySwap}b`);
  }
  if (host.MemoryReservation) add("--memory-reservation", `${host.MemoryReservation}b`);
  if (host.NanoCpus) add("--cpus", host.NanoCpus / 1e9);
  if (host.CpuShares) add("--cpu-shares", host.CpuShares);
  add("--cpuset-cpus", host.CpusetCpus);
  if (host.OomScoreAdj) add("--oom-score-adj", host.OomScoreAdj);
  add("--log-driver", host.LogConfig?.Type);
  for (const [name, value] of Object.entries(host.LogConfig?.Config ?? {})) add("--log-opt", `${name}=${value}`);

  // Its network.
  const mode = host.NetworkMode ?? "";
  const joined = Object.keys(old.NetworkSettings?.Networks ?? {});
  // Podman says "bridge" for every network of that kind, also for one somebody made.
  const main = !DEFAULT_NETWORK.test(mode) ? mode : joined.some((name) => DEFAULT_NETWORK.test(name)) ? null : (joined[0] ?? null);
  add("--network", main);
  each("--add-host", host.ExtraHosts);
  each("--dns", host.Dns);
  each("--dns-option", host.DnsOptions);
  each("--dns-search", host.DnsSearch);
  for (const [port, bindings] of Object.entries(host.PortBindings ?? {})) {
    for (const { HostIp = "", HostPort = "" } of bindings ?? []) {
      const ip = HostIp.includes(":") ? `[${HostIp}]` : HostIp;
      add("--publish", `${ip ? `${ip}:` : ""}${HostPort}:${port}`);
    }
  }
  const networks: string[] = [];
  for (const [name, network] of Object.entries(old.NetworkSettings?.Networks ?? {})) {
    if (network?.IPAMConfig?.IPv4Address || network?.IPAMConfig?.IPv6Address) refuse("a fixed IP address");
    if (name === main) each("--network-alias", network?.Aliases?.filter((alias) => alias !== shortId));
    else if (!DEFAULT_NETWORK.test(name) && !/^(host|container:)/.test(mode)) networks.push(name);
  }

  // Its files.
  for (const { Type, Name, Source, Destination, Mode = "", RW, Propagation = "" } of old.Mounts ?? []) {
    if (Type !== "bind" && Type !== "volume") {
      if (Type !== "tmpfs") refuse(`a mount of the kind "${Type}"`);
      continue;
    }
    const how = [
      ...(RW === false ? ["ro"] : []),
      ...Mode.split(",").filter((word) => /^z$/i.test(word)),
      ...(Type === "bind" && /^r?(shared|slave)$/.test(Propagation) ? [Propagation] : []),
    ].join(",");
    add("--volume", `${Type === "volume" ? Name : Source}:${Destination}${how && `:${how}`}`);
  }
  for (const [target, how] of Object.entries(host.Tmpfs ?? {})) add("--tmpfs", how ? `${target}:${how}` : target);

  // Its environment, without what the image and Podman put there.
  const given = (config.Env ?? []).filter(
    (entry) =>
      !from.Env?.includes(entry) &&
      !/^container=/.test(entry) &&
      !["HOME=/root", "TERM=xterm", `HOSTNAME=${config.Hostname}`].includes(entry)
  );
  if (given.some((entry) => /[\r\n]/.test(entry))) refuse("an environment variable with several lines");

  // Its command: `worker`.
  let command = same(config.Cmd, from.Cmd) ? [] : (config.Cmd ?? []);
  if (!same(config.Entrypoint, from.Entrypoint)) {
    const [program, ...rest] = config.Entrypoint ?? [];
    if (!program) refuse("no entrypoint");
    add("--entrypoint", program);
    command = [...rest, ...(config.Cmd ?? [])];
  }
  return { options, envFile: given.map((entry) => `${entry}\n`).join(""), command, networks };
}
