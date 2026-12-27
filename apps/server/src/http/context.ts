// The request a handler is serving, wherever it is needed: what `headers()`
// and `cookies()` from `next/headers` were in ApexAgent.
import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage<Request>();

/** Run `work` as part of serving `request`. */
export const withRequest = <T>(request: Request, work: () => T): T => storage.run(request, work);

/** The request being served; null outside one (a sweeper, a test that calls a store). */
export const currentRequest = (): Request | null => storage.getStore() ?? null;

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
