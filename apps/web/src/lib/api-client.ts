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

/** Fetch JSON from the app's API; a non-2xx response throws `ApiError` with the server's message. */
export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith("/api/auth/")) onSessionLost?.();
    const data = await res.json().catch(() => null);
    throw new ApiError(data?.error ?? res.statusText, res.status, data ?? undefined);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}
