// Server addresses: what may be typed, and whether an ApexBuild server answers there.

export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function ipv4(hostname: string): number[] | null {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) ? hostname.split(".").map(Number) : null;
}

/** An address of the range Tailscale gives out. What goes there is encrypted by it, also plain http. */
export function isTailnetHost(hostname: string): boolean {
  const [a, b] = ipv4(hostname) ?? [];
  return a === 100 && b! >= 64 && b! <= 127;
}

const PRIVATE_NAMES = [".localhost", ".local", ".lan", ".internal", ".home.arpa"];

/** An address or a name that only means something on this computer or in the network it is in (WebUrl.kt has the same). */
export function isPrivateHost(hostname: string): boolean {
  if (isLoopbackHost(hostname) || isTailnetHost(hostname)) return true;
  if (hostname.startsWith("[")) return /^\[(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(hostname);
  const address = ipv4(hostname);
  if (!address) return !hostname.includes(".") || PRIVATE_NAMES.some((name) => hostname.endsWith(name));
  const [a, b] = address;
  return a === 127 || a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** https anywhere, http only within a private network. */
export function isSecureUrl(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && isPrivateHost(url.hostname));
}

/** Others in the same network could read along: something to ask about first. */
export function isReadable(origin: string): boolean {
  const url = parseUrl(origin);
  return url?.protocol === "http:" && !isLoopbackHost(url.hostname) && !isTailnetHost(url.hostname);
}

export function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function isWebUrl(value: string): boolean {
  const protocol = parseUrl(value)?.protocol;
  return protocol === "http:" || protocol === "https:";
}

export type Normalized = { ok: true; origin: string } | { ok: false; error: string };

/**
 * What the user typed, as a server origin. Without a scheme it is https, or http
 * for this computer and an IP address in a private network.
 */
export function normalizeServerUrl(input: string): Normalized {
  let text = input.trim();
  if (!text) return { ok: false, error: "Enter the server's URL." };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const host = parseUrl(`http://${text}`)?.hostname ?? "";
    const plain = isLoopbackHost(host) || ((ipv4(host) !== null || host.startsWith("[")) && isPrivateHost(host));
    text = `${plain ? "http" : "https"}://${text}`;
  }
  const url = parseUrl(text);
  if (!url || !url.hostname) return { ok: false, error: "That is not a valid URL." };
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "Use an https:// URL." };
  if (url.username || url.password) return { ok: false, error: "Leave the user name and password out of the URL." };
  if (!isSecureUrl(url)) return { ok: false, error: "Use https. Plain http only works for a computer in your own network." };
  return { ok: true, origin: url.origin };
}

export type Probe = { ok: true; origin: string } | { ok: false; error: string };

export const OPTIONS_PATH = "/api/auth/options";

/**
 * Asks `GET /api/auth/options`: an ApexBuild server answers JSON with `mode`.
 * Another computer's desktop app says with `pairing` that it takes other devices
 * (docs/architecture.md §5.9).
 */
export async function probeServer(
  origin: string,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  timeoutMs = 10_000,
): Promise<Probe> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetchImpl(`${origin}${OPTIONS_PATH}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    body = response.ok ? await response.json().catch(() => null) : null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Could not reach ${origin}: ${reason}` };
  }
  if (!response.ok) return { ok: false, error: `${origin} answered ${response.status}. Is it an ApexBuild server?` };
  const { mode, pairing } = (body ?? {}) as { mode?: unknown; pairing?: unknown };
  if (typeof mode !== "string") return { ok: false, error: `${origin} is not an ApexBuild server.` };
  if (mode === "local" && pairing !== true) {
    return { ok: false, error: `${origin} is a desktop app that doesn't let other devices connect. Allow it there under Settings → This computer.` };
  }
  // A server that redirects (www, http to https) is used at its final address.
  const final = response.url ? parseUrl(response.url) : null;
  if (final && final.origin !== origin) {
    const downgraded = origin.startsWith("https:") && final.protocol !== "https:";
    if (final.pathname !== OPTIONS_PATH || !isSecureUrl(final) || downgraded) {
      return { ok: false, error: `${origin} redirects to an address that can't be used.` };
    }
    return { ok: true, origin: final.origin };
  }
  return { ok: true, origin };
}
