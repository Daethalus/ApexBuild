// The server as a process of its own on a given data directory, with its worker
// and the scripted runtime, and people who use it over HTTP. Import `env.ts`
// first.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { after } from "node:test";

const entry = path.join(import.meta.dirname, "../../src/index.ts");
const children = new Set<ChildProcess>();
after(() => {
  for (const child of children) child.kill("SIGKILL");
});

/** The server as a process on `directory`: its address, or the code and text it failed with. */
export async function startOn(
  directory: string,
  env: Record<string, string> = {},
  user: { uid?: number; gid?: number } = {}
) {
  const child = spawn(process.execPath, [entry], {
    ...user,
    env: {
      ...process.env,
      APEX_DATA_DIR: directory,
      APEX_PORT: "0",
      APEX_WORKER_SLOTS: "1",
      // This checkout's, unlike `env.ts`.
      APEX_RUNNER_ENTRY: "",
      APEX_ENABLE_SCRIPTED_RUNTIME: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let output = "";
  let errors = "";
  child.stderr!.on("data", (chunk) => (errors += chunk));
  const exited = new Promise<number | null>((resolve) =>
    child.once("close", (code) => {
      children.delete(child);
      resolve(code);
    })
  );
  const url = await Promise.race([
    new Promise<string>((resolve) =>
      child.stdout!.on("data", (chunk) => {
        output += chunk;
        const line = /^APEX_READY (.*)$/m.exec(output);
        if (line) resolve(JSON.parse(line[1]).url);
      })
    ),
    exited.then(() => null),
  ]);
  return {
    url: url!,
    errors: () => errors,
    exited,
    stop: (signal: NodeJS.Signals = "SIGTERM") => {
      child.kill(signal);
      return exited;
    },
  };
}

export type Api = (path: string, options?: { method?: string; body?: unknown; status?: number }) => Promise<any>;

export const apiWith =
  (url: string, cookie: string): Api =>
  async (route, { method = "GET", body, status = 200 } = {}) => {
    const response = await fetch(`${url}/api${route}`, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${route}: ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

export const cookieOf = (response: Response) => response.headers.getSetCookie()[0].split(";")[0];

/** What makes it the server of the desktop app. */
export const LOCAL = { APEX_MODE: "local", APEX_LAUNCH_TOKEN: "launch-token" };

/** The owner of a `local` server, signed in as the desktop app does it. */
export async function localOwner(url: string): Promise<Api> {
  const response = await fetch(`${url}/api/auth/local?token=${LOCAL.APEX_LAUNCH_TOKEN}`, { redirect: "manual" });
  return apiWith(url, cookieOf(response));
}

/**
 * Lets the server's own worker run agents as processes, as `local` mode does by
 * itself: test machines have no Docker, which is what `server` mode starts
 * with. `api` is a server admin's, e.g. of the first account.
 */
export const useLocalRuntime = (api: Api) =>
  api("/workers/local/settings", { method: "PATCH", body: { runtime: "local" } });
