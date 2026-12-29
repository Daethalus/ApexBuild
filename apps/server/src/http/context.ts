// The request a handler is serving, wherever it is needed: what `headers()`
// and `cookies()` from `next/headers` were in ApexAgent.
import { AsyncLocalStorage } from "node:async_hooks";

type Served = { request: Request; fromDevice: boolean };

const storage = new AsyncLocalStorage<Served>();

/** Run `work` as part of serving `request`. */
export const withRequest = <T>(request: Request, work: () => T, fromDevice = false): T =>
  storage.run({ request, fromDevice }, work);

/** The request being served; null outside one (a sweeper, a test that calls a store). */
export const currentRequest = (): Request | null => storage.getStore()?.request ?? null;

/** Whether that request came to the desktop app's server from another device (docs/architecture.md §5.9). */
export const isFromDevice = (): boolean => storage.getStore()?.fromDevice ?? false;

/** The value of one cookie, or null. */
export function requestCookie(request: Request | null, name: string): string | null {
  const header = request?.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at === -1 || part.slice(0, at).trim() !== name) continue;
    const value = part.slice(at + 1).trim().replace(/^"(.*)"$/, "$1");
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}
