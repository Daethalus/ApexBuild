// What the environment configures (docs/architecture.md §5.1). Every variable
// is optional. Read on each call, so tests can set them; nothing here is hot.
import path from "node:path";

export type Mode = "local" | "server";

const value = (name: string): string | undefined => process.env[name]?.trim() || undefined;

/** `local`: one person's desktop app. `server`: accounts, reachable from outside. */
export function mode(): Mode {
  const raw = value("APEX_MODE") ?? "server";
  if (raw !== "local" && raw !== "server") throw new Error(`APEX_MODE must be "local" or "server", not "${raw}".`);
  return raw;
}

export const isLocalMode = (): boolean => mode() === "local";

/** Everything the server stores. */
export const dataDirectory = (): string => path.resolve(value("APEX_DATA_DIR") ?? "data");

/** The address to listen on. `local` mode never listens anywhere but on this machine. */
export const listenHost = (): string => (isLocalMode() ? "127.0.0.1" : (value("APEX_HOST") ?? "0.0.0.0"));

function integer(name: string, fallback: number, min: number, max: number): number {
  const raw = value(name);
  if (raw === undefined) return fallback;
  const number = Number(raw);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, not "${raw}".`);
  }
  return number;
}

/** `0` picks a free port. */
export const listenPort = (): number => integer("APEX_PORT", 3000, 0, 65_535);

/** Runs at once; `0` starts no worker. */
export const workerSlots = (): number => integer("APEX_WORKER_SLOTS", 4, 0, 32);

/** A switch: true/false, 1/0, yes/no or on/off. */
function flag(name: string): boolean {
  const raw = value(name)?.toLowerCase();
  if (raw === undefined || ["false", "0", "no", "off"].includes(raw)) return false;
  if (["true", "1", "yes", "on"].includes(raw)) return true;
  throw new Error(`${name} must be true or false, not "${raw}".`);
}

/** What the `worker` command reads. Throws when it can't work. */
export function externalWorkerConfig() {
  const raw = value("APEX_SERVER_URL");
  if (!raw) throw new Error("Set APEX_SERVER_URL to the address of the ApexBuild server.");
  if (!/^https?:$/.test(URL.parse(raw)?.protocol ?? "")) {
    throw new Error(`APEX_SERVER_URL must be an http:// or https:// URL, not "${raw}".`);
  }
  const token = value("APEX_WORKER_TOKEN");
  if (!token) throw new Error("Set APEX_WORKER_TOKEN to the token shown when the worker was added in Server settings, Workers.");
  return {
    serverUrl: raw.replace(/\/+$/, ""),
    token,
    slots: integer("APEX_WORKER_SLOTS", 4, 1, 32),
    /** How long the current runs get to end after SIGTERM. */
    drainMs: integer("APEX_WORKER_DRAIN_MS", 25_000, 0, 24 * 60 * 60_000),
    /** This machine holds nothing else, so agents need no guard. */
    sandboxed: flag("APEX_LOCAL_SANDBOXED"),
  };
}

/** The URL people open, when it differs from the address the server listens on. Without a trailing slash. */
export function publicUrl(): string | null {
  const raw = value("APEX_PUBLIC_URL");
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`APEX_PUBLIC_URL isn't a URL: "${raw}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("APEX_PUBLIC_URL must start with http:// or https://.");
  }
  return raw.replace(/\/+$/, "");
}

/** `local` mode: the secret of the automatic sign-in. */
export const launchToken = (): string | null => value("APEX_LAUNCH_TOKEN") ?? null;

/** Where the web app's files are, when set. */
export const webDirectory = (): string | null => {
  const raw = value("APEX_WEB_DIR");
  return raw ? path.resolve(raw) : null;
};

/** The runner's entry script, when set. */
export const runnerEntry = (): string | null => {
  const raw = value("APEX_RUNNER_ENTRY");
  return raw ? path.resolve(raw) : null;
};

/** Check every variable, so a mistake stops the start instead of the first request that needs it. */
export function checkConfig(): void {
  mode();
  listenPort();
  if (workerSlots() > 0 && flag("APEX_LOCAL_SANDBOXED")) {
    throw new Error(
      "APEX_LOCAL_SANDBOXED is for external workers only. This server's own worker runs next to its database and keys, " +
        "so its agents stay guarded. Unset it, or set APEX_WORKER_SLOTS=0 and add a worker on another machine."
    );
  }
  publicUrl();
}
