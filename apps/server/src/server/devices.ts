// The devices paired with the desktop app's server (docs/architecture.md §5.9).
// `local` mode has no passwords: the owner makes a code at the computer, and who
// enters it on another device gets a browser session of its own. That one can do
// less than the computer's (`requireThisComputer`), and be removed.
import { createHash, randomInt, timingSafeEqual } from "node:crypto";

import { and, desc, eq, gt, isNotNull } from "drizzle-orm";

import { PAIRING_CODE_DIGITS, type PairedDevice, type PairingCode } from "@apex/protocol/remote-access";

import type { AuthUser } from "../lib/auth/types.ts";

import { AuthError, createAuthSession, ensureLocalOwner, userById } from "./auth-store.ts";
import { db, isUuid } from "./db/index.ts";
import { authSessions } from "./db/schema.ts";
import { dropRemoteConnections, remoteAccessOn } from "./remote-access.ts";

const CODE_TTL_MS = 5 * 60_000;
/** Wrong codes until a code no longer counts. With 8 digits, a chance of one in 20 million to guess it. */
const MAX_GUESSES = 5;

/** The one code that waits for a device. Only in memory: a restart ends it. */
let pairing: { digest: Buffer; expiresAt: Date; guesses: number } | null = null;

const digest = (code: string) => createHash("sha256").update(code).digest();

function waiting() {
  if (pairing && pairing.expiresAt.getTime() <= Date.now()) pairing = null;
  return pairing;
}

/** Make a code. The one before no longer counts. */
export function startPairing(): PairingCode {
  if (!remoteAccessOn()) throw new AuthError("Allow other devices to connect first.", 409);
  const code = String(randomInt(10 ** PAIRING_CODE_DIGITS)).padStart(PAIRING_CODE_DIGITS, "0");
  pairing = { digest: digest(code), expiresAt: new Date(Date.now() + CODE_TTL_MS), guesses: 0 };
  return { code, expiresAt: pairing.expiresAt.toISOString() };
}

export function cancelPairing(): void {
  pairing = null;
}

export function pairingState(): { expiresAt: string } | null {
  const now = waiting();
  return now && { expiresAt: now.expiresAt.toISOString() };
}

/** Sign a device in as the owner with the code. It counts once. */
export async function pairDevice(
  code: unknown,
  userAgent: string | null
): Promise<{ user: AuthUser; token: string; expiresAt: Date }> {
  const digits = typeof code === "string" ? code.replace(/[\s-]/g, "") : "";
  if (!/^\d+$/.test(digits) || digits.length !== PAIRING_CODE_DIGITS) {
    throw new AuthError(`Enter the ${PAIRING_CODE_DIGITS} digits shown on the computer.`, 400);
  }
  const wanted = remoteAccessOn() ? waiting() : null;
  if (!wanted || !timingSafeEqual(digest(digits), wanted.digest)) {
    if (wanted && ++wanted.guesses >= MAX_GUESSES) pairing = null;
    // The same without a code: nobody learns whether one is waiting.
    throw new AuthError("This code is wrong or no longer valid. Check it, or make a new one on the computer.", 403);
  }
  // Before anything is awaited, so two devices can't use it both.
  pairing = null;
  const ownerId = await ensureLocalOwner();
  const session = await createAuthSession(ownerId, undefined, deviceName(userAgent));
  return { user: (await userById(ownerId))!, ...session };
}

export async function listDevices(userId: string): Promise<PairedDevice[]> {
  const rows = await db()
    .select()
    .from(authSessions)
    .where(and(eq(authSessions.userId, userId), isNotNull(authSessions.device), gt(authSessions.expiresAt, new Date())))
    .orderBy(desc(authSessions.createdAt));
  return rows.map((row) => ({
    id: row.id,
    name: row.device!,
    pairedAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  }));
}

/** Sign a device out, at once: an event stream it has open ends too. */
export async function removeDevice(userId: string, id: string): Promise<void> {
  const removed = isUuid(id)
    ? await db()
        .delete(authSessions)
        .where(and(eq(authSessions.id, id), eq(authSessions.userId, userId), isNotNull(authSessions.device)))
        .returning({ id: authSessions.id })
    : [];
  if (removed.length === 0) throw new AuthError("Device not found", 404);
  dropRemoteConnections();
}

/** What to call a device, from its browser's `User-Agent`: "Pixel 8", "Safari on iPhone", "ApexBuild on macOS". */
export function deviceName(userAgent: string | null): string {
  const agent = userAgent ?? "";
  // A web view names the phone, as the mobile app's does; Chrome and newer web views only say "K".
  const model = /; wv\)/.test(agent) && /Android [^;)]+; ([^;)]+?)(?: Build\/[^;)]*)?;/.exec(agent)?.[1];
  if (model && model !== "K") return model.slice(0, 60);
  const system = (
    [
      [/iPhone/, "iPhone"],
      [/iPad/, "iPad"],
      [/Android/, "Android"],
      [/Windows/, "Windows"],
      [/Mac OS X|Macintosh/, "macOS"],
      [/CrOS/, "ChromeOS"],
      [/Linux/, "Linux"],
    ] as const
  ).find(([pattern]) => pattern.test(agent))?.[1];
  // Each also claims to be the ones after it.
  const browser = (
    [
      [/Electron\//, "ApexBuild"],
      [/Edg(e|A|iOS)?\//, "Edge"],
      [/Firefox\/|FxiOS\//, "Firefox"],
      [/SamsungBrowser\//, "Samsung Internet"],
      [/Chrome\/|CriOS\//, "Chrome"],
      [/Safari\//, "Safari"],
    ] as const
  ).find(([pattern]) => pattern.test(agent))?.[1];
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? "Unknown device";
}
