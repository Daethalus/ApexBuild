// What a worker is doing and how it runs agents, in a person's words: for the
// list of workers and for a worker's own page. A server or worker that doesn't
// report a field yet leaves it out; then nothing is claimed about it.
import type { WorkerEngine, WorkerSettings } from "@apex/protocol/worker-settings";
import type { WorkerInfo } from "@apex/protocol/workers";

export type WorkerState = "online" | "offline" | "preparing" | "problem" | "off";

export const STATE_LABEL: Record<WorkerState, string> = {
  online: "Online",
  offline: "Offline",
  preparing: "Preparing",
  problem: "Problem",
  off: "Turned off",
};

export const displayName = (worker: Pick<WorkerInfo, "id" | "builtIn">) =>
  worker.builtIn ? "Built-in worker" : worker.id;

/** The same for a worker that is only known by its id. */
export const workerName = (id: string) => displayName({ id, builtIn: id === "local" });

export const workerHref = (id: string) => `/settings/workers/${encodeURIComponent(id)}`;

export function workerState({
  online,
  settings,
  status,
}: Pick<WorkerInfo, "online" | "status"> & { settings: Pick<WorkerSettings, "enabled"> }): WorkerState {
  if (!online) return "offline";
  if (settings?.enabled === false) return "off";
  if (status?.state === "preparing" || status?.state === "problem") return status.state;
  return "online";
}

export const ENGINE_LABEL: Record<Exclude<WorkerEngine, "auto">, string> = {
  docker: "Docker",
  podman: "Podman",
};

/** How a worker runs agents. The overview doesn't say what is installed on its machine. */
type RunsWith = {
  settings: Pick<WorkerSettings, "runtime" | "fullAccess" | "engine" | "sandbox" | "gpu">;
  capabilities?: WorkerInfo["capabilities"];
};

/** The engine a worker uses: the chosen one, or for `auto` the one that was found first. */
function engineInUse({ settings, capabilities }: RunsWith) {
  if (settings && settings.engine !== "auto") return settings.engine;
  return (["docker", "podman"] as const).find((engine) => capabilities?.[engine].available) ?? null;
}

/** "29.1.3" as "29.1"; anything else as it is. */
const shortVersion = (version: string) => /^\d+\.\d+/.exec(version)?.[0] ?? version;

/** How it runs agents, e.g. "Containers · Docker 29.1". Null while its settings aren't known. */
export function runsWith(worker: RunsWith): string | null {
  const { settings, capabilities } = worker;
  if (!settings) return null;
  if (settings.runtime === "local") return `This machine, ${settings.fullAccess ? "full" : "limited"} access`;
  const engine = engineInUse(worker);
  const found = engine ? capabilities?.[engine] : undefined;
  const version = found?.available && found.detail ? ` ${shortVersion(found.detail)}` : "";
  return [
    settings.sandbox ? "Sandboxes" : "Containers",
    ...(settings.gpu ? ["GPU"] : []),
    ...(engine ? [`${ENGINE_LABEL[engine]}${version}`] : []),
  ].join(" · ");
}

export function formatAgo(at: number, now: number) {
  const s = Math.floor((now - at) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export const runs = (count: number) => (count === 1 ? "1 run" : `${count} runs`);
