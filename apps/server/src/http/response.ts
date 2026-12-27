// A `Response` that can set cookies, for the few routes that do.

export type CookieOptions = {
  httpOnly?: boolean;
  sameSite?: "lax" | "strict" | "none";
  secure?: boolean;
  path?: string;
  /** Seconds. */
  maxAge?: number;
  expires?: Date;
};

function serializeCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (options.path) parts.push(`Path=${options.path}`);
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.secure) parts.push("Secure");
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.sameSite) parts.push(`SameSite=${options.sameSite[0].toUpperCase()}${options.sameSite.slice(1)}`);
  return parts.join("; ");
}

export class ApiResponse extends Response {
  setCookie(name: string, value: string, options: CookieOptions = {}): void {
    this.headers.append("Set-Cookie", serializeCookie(name, value, options));
  }

  static override json(body: unknown, init: ResponseInit = {}): ApiResponse {
    const headers = new Headers(init.headers);
    if (!headers.has("content-type")) headers.set("Content-Type", "application/json");
    return new ApiResponse(JSON.stringify(body), { ...init, headers });
  }

  static override redirect(url: string | URL, status = 307): ApiResponse {
    return new ApiResponse(null, { status, headers: { Location: String(url) } });
  }
}
