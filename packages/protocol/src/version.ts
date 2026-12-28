// Wire version of the runner and worker APIs, and the two headers that make an
// update safe for whoever is already running. No dependencies: imported by the
// server, the runner and the worker.
//
// A runner outlives the backend it started against: a run in progress
// while the server restarts into a newer version. So the backend accepts this version and the one before it,
// and every runner and worker says which one it speaks.

/**
 * Bumped only for a change an older runner can't handle. Additive changes
 * (a new optional field) don't need a bump; removing or repurposing a field
 * takes two releases: one where both are accepted, one where the old one goes.
 *
 * 1: what shipped before the header existed (no `X-Apex-Protocol` at all).
 * 2: the header, `X-Apex-Api` in the worker and runner APIs.
 */
export const PROTOCOL_VERSION = 2;

/** The oldest version the backend still serves. */
export const MIN_PROTOCOL_VERSION = PROTOCOL_VERSION - 1;

/** A request's protocol version: `X-Apex-Protocol`. Absent counts as 1. */
export const PROTOCOL_HEADER = "x-apex-protocol";

/**
 * Marks a response as Apex's own: `X-Apex-Api: 1` on every `/api/runner/*`
 * and `/api/worker/*` response. A 404 or 403
 * without it came from a proxy, a CDN or a crash page, so the runner and the
 * worker retry instead of believing the run ended. It names a response's
 * origin; it is not a credential, and copying it can only reproduce today's
 * behaviour.
 */
export const API_HEADER = "x-apex-api";
export const API_HEADER_VALUE = "1";

/**
 * The version a request speaks. `null` (no header) is version 1: every runner
 * and worker built before the header existed. A value that isn't a positive
 * integer is treated as unsupported, not as 1.
 */
export function protocolVersionOf(headers: { get(name: string): string | null }): number | null {
  const raw = headers.get(PROTOCOL_HEADER)?.trim();
  if (!raw) return 1;
  if (!/^\d{1,6}$/.test(raw)) return null;
  const version = Number(raw);
  return version >= 1 ? version : null;
}

/** Whether this backend serves a request's protocol version. */
export function isProtocolSupported(version: number | null): boolean {
  return version !== null && version >= MIN_PROTOCOL_VERSION && version <= PROTOCOL_VERSION;
}

/** Whether a response came from Apex itself rather than whatever sat in front of it. */
export function isApexResponse(headers: { get(name: string): string | null }): boolean {
  return headers.get(API_HEADER) === API_HEADER_VALUE;
}
