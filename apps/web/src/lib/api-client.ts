// JSON fetch helper for the browser-side API clients.

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The error response's JSON, when it had more than `error` to say (e.g. a 409's current version). */
    readonly body?: unknown
  ) {
    super(message);
    this.name = "ApiError";
  }
}

let onSessionLost: (() => void) | null = null;

/** Called when a request says nobody is signed in: the page's data was read by an account that is gone. */
export function setSessionLostHandler(handler: () => void): void {
  onSessionLost = handler;
}

let onNotFound: ((url: string) => void) | null = null;

/** Called with the URL of a request that says 404: what it names is gone, or its workspace is for this user. */
export function setNotFoundHandler(handler: ((url: string) => void) | null): void {
  onNotFound = handler;
}

/** For what isn't asked with `request`: an event stream that ended. */
export const reportNotFound = (url: string) => onNotFound?.(url);

/** Fetch JSON from the app's API; a non-2xx response throws `ApiError` with the server's message. */
export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith("/api/auth/")) onSessionLost?.();
    if (res.status === 404) reportNotFound(url);
    const data = await res.json().catch(() => null);
    throw new ApiError(data?.error ?? res.statusText, res.status, data ?? undefined);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}
