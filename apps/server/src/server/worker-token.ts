// The token of the built-in worker for `/api/worker/*`: generated at each
// start and never stored, so only code in this process can know it.
import { randomBytes, timingSafeEqual } from "node:crypto";

const token = randomBytes(32).toString("base64url");

export const workerToken = (): string => token;

export function isWorkerToken(value: string | null): boolean {
  const actual = Buffer.from(value ?? "");
  const wanted = Buffer.from(token);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
