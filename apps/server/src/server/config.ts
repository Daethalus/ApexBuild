// What the environment configures (docs/architecture.md §5.1). Every variable
// is optional. Read on each call, so tests can set them; nothing here is hot.
import path from "node:path";

import { type Build, buildFrom } from "@apex/protocol/updates";
import { IMAGE_REFERENCE } from "@apex/protocol/worker-settings";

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

/** ApexBuild's own image, for a machine that can't get the public one. Null: the worker finds it. */
export function apexImage(): string | null {
  const image = value("APEX_IMAGE");
  if (image && !IMAGE_REFERENCE.test(image)) {
    throw new Error(`APEX_IMAGE must be an image name such as registry.example.com/apexbuild:1.2.0, not "${image}".`);
  }
  return image ?? null;
}

/** The published build this process is; null in a checkout, in the desktop app and in an image somebody built. */
export const currentBuild = (): Build | null => (isLocalMode() ? null : buildFrom(process.env));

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
  apexImage();
  publicUrl();
}
