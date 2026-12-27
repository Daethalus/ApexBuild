// Who a request to `/api/worker/*` comes from. The bearer token alone says so:
//
// - The built-in worker's token is generated at each start and never stored,
//   so only code in this process can know it.
// - An external worker's token is created by a server admin (`workers-store.ts`)
//   and stored as a hash. `local` mode has no external workers and refuses them.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { isLocalMode } from "./config.ts";
import { db, type Tx } from "./db/index.ts";
import { externalWorkers, workers } from "./db/schema.ts";

/** The built-in worker's id. No external worker can have it. */
export const BUILT_IN_WORKER = "local";

/** An expected failure of the worker API, answered with its status. */
export class WorkerError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = "WorkerError";
  }
}

/** The worker behind a request, from its token. */
export type WorkerCredential = {
  workerId: string;
  /** The hash of an external worker's token; null for the built-in worker. */
  tokenHash: string | null;
};

/** One process of a worker. */
export type WorkerCaller = WorkerCredential & { instanceId: string };

const TOKEN_PREFIX = "apexw_";
const TOKEN_SHAPE = /^apexw_[A-Za-z0-9_-]{43}$/;

const builtInToken = randomBytes(32).toString("base64url");

/** The built-in worker's token. */
export const workerToken = (): string => builtInToken;

export const newWorkerToken = (): string => TOKEN_PREFIX + randomBytes(32).toString("base64url");

export const hashWorkerToken = (token: string): string => createHash("sha256").update(token).digest("hex");

function isBuiltInToken(value: string): boolean {
  const actual = Buffer.from(value);
  const wanted = Buffer.from(builtInToken);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

const refused = () =>
  new WorkerError("The worker token isn't valid. A worker that was removed needs a new one: Server settings, Workers.", 401);

/** The worker whose token `Authorization: Bearer <token>` carries. Throws a 401 `WorkerError`. */
export async function authenticateWorker(request: Request): Promise<WorkerCredential> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) throw refused();
  if (isBuiltInToken(token)) return { workerId: BUILT_IN_WORKER, tokenHash: null };
  if (isLocalMode() || !TOKEN_SHAPE.test(token)) throw refused();
  const tokenHash = hashWorkerToken(token);
  const [worker] = await db()
    .select({ id: externalWorkers.id })
    .from(externalWorkers)
    .where(eq(externalWorkers.tokenHash, tokenHash));
  if (!worker) throw refused();
  return { workerId: worker.id, tokenHash };
}

/**
 * Throw when the worker was removed since its request was authenticated: a
 * claim waits up to 25 s, and must not take a run with a revoked token.
 */
export async function assertNotRevoked(tx: Tx, credential: WorkerCredential): Promise<void> {
  if (credential.tokenHash === null) return;
  const [worker] = await tx
    .select({ id: externalWorkers.id })
    .from(externalWorkers)
    .where(and(eq(externalWorkers.id, credential.workerId), eq(externalWorkers.tokenHash, credential.tokenHash)));
  if (!worker) throw refused();
}

export const takenOver = () =>
  new WorkerError("Another process with the same worker token took over.", 409);

/** Throw unless the caller's token is valid and its process is the worker's current one. */
export async function assertCurrentWorker(tx: Tx, caller: WorkerCaller): Promise<void> {
  await assertNotRevoked(tx, caller);
  const [worker] = await tx
    .select({ instanceId: workers.instanceId })
    .from(workers)
    .where(eq(workers.id, caller.workerId));
  if (worker && worker.instanceId !== caller.instanceId) throw takenOver();
}
