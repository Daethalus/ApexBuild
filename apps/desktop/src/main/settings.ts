// The desktop app's own settings, one small JSON file in userData.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export type WindowState = { x?: number; y?: number; width: number; height: number; maximized: boolean };

export type Settings = {
  /** The local server's port, kept so the page's origin doesn't change. */
  port: number | null;
  /** This computer's own server or `remoteUrl`. Null until the user chose, on the first start. */
  mode: "local" | "remote" | null;
  remoteUrl: string | null;
  /** Origins of servers connected to, newest first. */
  recentServers: string[];
  window: WindowState;
};

export const MAX_RECENT = 5;

export function defaultSettings(): Settings {
  return { port: null, mode: null, remoteUrl: null, recentServers: [], window: { width: 1280, height: 820, maximized: false } };
}

const int = (value: unknown, min: number, max: number): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** Keeps whatever is valid and takes the default for the rest. */
export function parseSettings(text: string): Settings {
  const settings = defaultSettings();
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text);
    if (!raw || typeof raw !== "object") return settings;
  } catch {
    return settings;
  }
  if (int(raw.port, 1024, 65535)) settings.port = raw.port;
  if (typeof raw.remoteUrl === "string") settings.remoteUrl = raw.remoteUrl;
  if (raw.mode === "local" || (raw.mode === "remote" && settings.remoteUrl)) settings.mode = raw.mode;
  if (Array.isArray(raw.recentServers)) {
    settings.recentServers = raw.recentServers.filter((s): s is string => typeof s === "string").slice(0, MAX_RECENT);
  }
  const win = raw.window as Partial<WindowState> | undefined;
  if (win && int(win.width, 400, 20000) && int(win.height, 300, 20000)) {
    settings.window = { width: win.width, height: win.height, maximized: win.maximized === true };
    if (int(win.x, -100000, 100000) && int(win.y, -100000, 100000)) {
      settings.window.x = win.x;
      settings.window.y = win.y;
    }
  }
  return settings;
}

export function loadSettings(file: string): Settings {
  try {
    return parseSettings(readFileSync(file, "utf8"));
  } catch {
    return defaultSettings();
  }
}

/** Written to a temporary file first, so a crash never leaves half a file. */
export function saveSettings(file: string, settings: Settings): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(temporary, file);
}

export function addRecent(recent: string[], origin: string): string[] {
  return [origin, ...recent.filter((other) => other !== origin)].slice(0, MAX_RECENT);
}
