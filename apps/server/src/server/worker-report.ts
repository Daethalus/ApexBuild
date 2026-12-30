// Checks what a worker's heartbeat says about its machine, its settings, its
// images and the session files it keeps (docs/runtimes.md). All of it is
// optional: a malformed part is dropped and never refuses the heartbeat, which
// is what keeps the worker's lease and its runs.
import {
  isSandboxIsolation,
  type ImageReport,
  type ImageLogChunk,
  MAX_SESSION_DATA_ITEMS,
  type RepositoryCopy,
  type SessionDataItem,
  type SessionDataReport,
  type WorkerIdentity,
} from "@apex/protocol/dispatch";
import { BUILD_ID, type WorkerUpdateReport, type WorkerVersion } from "@apex/protocol/updates";
import type { Availability, WorkerCapabilities, WorkerLoad, WorkerStatus } from "@apex/protocol/worker-settings";
import { type ImageState, MAX_IMAGE_LOG_CHARS } from "@apex/protocol/workspace-image";

import { isUuid } from "./db/index.ts";

const MAX_MESSAGE_CHARS = 300;
const MAX_DETAIL_CHARS = 200;
const MAX_IMAGES = 2_000;
const MAX_COPIES = 2_000;
const MAX_GPUS = 64;
const IMAGE_STATES: readonly unknown[] = ["queued", "preparing", "ready", "failed"] satisfies ImageState[];

/** `WantedImage.id`. */
export const IMAGE_ID = /^img_[a-z0-9]{20}$/;

/** `SessionDataItem.engine`. */
export const ENGINE = /^[a-z0-9-]{1,32}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isPercent = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 100;

/** Text for people on one line, cut to `max`. Undefined for anything else, also for none. */
function line(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\s\p{Cc}]+/gu, " ").trim().toWellFormed();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1).toWellFormed()}…` : text;
}

function parseAvailability(raw: unknown): Availability | null {
  if (!isObject(raw) || typeof raw.available !== "boolean") return null;
  const reason = line(raw.reason, MAX_MESSAGE_CHARS);
  const detail = line(raw.detail, MAX_DETAIL_CHARS);
  const unknown = !raw.available && raw.unknown === true;
  return { available: raw.available, ...(reason && { reason }), ...(detail && { detail }), ...(unknown && { unknown }) };
}

export function parseCapabilities(raw: unknown): WorkerCapabilities | undefined {
  if (!isObject(raw)) return undefined;
  const platform = line(raw.platform, 64);
  const arch = line(raw.arch, 64);
  const docker = parseAvailability(raw.docker);
  const podman = parseAvailability(raw.podman);
  const sandbox = parseAvailability(raw.sandbox);
  const gpu = parseAvailability(raw.gpu);
  if (!platform || !arch || !docker || !podman || !sandbox || !gpu) return undefined;
  return { platform, arch, docker, podman, sandbox, gpu };
}

export function parseStatus(raw: unknown): WorkerStatus | undefined {
  if (!isObject(raw) || !isCount(raw.revision)) return undefined;
  if (raw.state !== "preparing" && raw.state !== "ready" && raw.state !== "problem") return undefined;
  const message = line(raw.message, MAX_MESSAGE_CHARS);
  return { revision: raw.revision, state: raw.state, ...(message && { message }) };
}

export function parseLoad(raw: unknown): WorkerLoad | undefined {
  if (!isObject(raw)) return undefined;
  const { cpuPercent, memory, disk, gpuPercents } = raw;
  const load: WorkerLoad = {};
  if (isPercent(cpuPercent)) load.cpuPercent = cpuPercent;
  if (isObject(memory) && isCount(memory.usedBytes) && isCount(memory.totalBytes) && memory.usedBytes <= memory.totalBytes) {
    load.memory = { usedBytes: memory.usedBytes, totalBytes: memory.totalBytes };
  }
  if (isObject(disk) && isCount(disk.readBytesPerSecond) && isCount(disk.writtenBytesPerSecond)) {
    load.disk = { readBytesPerSecond: disk.readBytesPerSecond, writtenBytesPerSecond: disk.writtenBytesPerSecond };
  }
  if (Array.isArray(gpuPercents) && gpuPercents.length > 0 && gpuPercents.length <= MAX_GPUS && gpuPercents.every(isPercent)) {
    load.gpuPercents = gpuPercents;
  }
  return load;
}

export function parseVersion(raw: unknown): WorkerVersion | undefined {
  if (!isObject(raw) || typeof raw.build !== "string" || !BUILD_ID.test(raw.build)) return undefined;
  const reason = line(raw.reason, MAX_MESSAGE_CHARS);
  return { build: raw.build, updatable: raw.updatable === true, ...(reason && { reason }) };
}

const UPDATE_STATES: readonly unknown[] = ["downloading", "waiting", "replacing", "failed"] satisfies WorkerUpdateReport["state"][];

export function parseUpdate(raw: unknown): WorkerUpdateReport | undefined {
  if (!isObject(raw) || typeof raw.build !== "string" || !BUILD_ID.test(raw.build) || !UPDATE_STATES.includes(raw.state)) return undefined;
  const message = line(raw.message, MAX_MESSAGE_CHARS);
  return { build: raw.build, state: raw.state as WorkerUpdateReport["state"], ...(message && { message }) };
}

/** The images in the report that can be read; undefined when it isn't a list. */
export function parseImages(raw: unknown): ImageReport[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const images = new Map<string, ImageReport>();
  for (const item of raw.slice(0, MAX_IMAGES)) {
    if (!isObject(item) || typeof item.id !== "string" || !IMAGE_ID.test(item.id)) continue;
    if (!IMAGE_STATES.includes(item.state)) continue;
    const error = line(item.error, MAX_MESSAGE_CHARS);
    images.set(item.id, {
      id: item.id,
      state: item.state as ImageState,
      ...(error && { error }),
      ...(typeof item.commit === "string" && /^[0-9a-f]{7,64}$/i.test(item.commit) && { commit: item.commit }),
      ...(isCount(item.sizeBytes) && { sizeBytes: item.sizeBytes }),
    });
  }
  return [...images.values()];
}

/** Which copy of which session's files something is about. */
export const copyKey = ({ sessionId, engine, isolation }: Pick<SessionDataItem, "sessionId" | "engine" | "isolation">) =>
  `${sessionId} ${engine ?? ""} ${isolation ?? ""}`;

/** The copies in the report that can be read; undefined when it has no list. */
export function parseSessionData(raw: unknown): SessionDataReport | undefined {
  if (!isObject(raw) || !Array.isArray(raw.items)) return undefined;
  const items = new Map<string, SessionDataItem>();
  for (const item of raw.items.slice(0, MAX_SESSION_DATA_ITEMS)) {
    if (!isObject(item) || !isUuid(item.sessionId)) continue;
    if (item.state !== "ready" && item.state !== "compacted") continue;
    // A copy whose name can't be read can't be judged either.
    const { engine, isolation } = item;
    if (engine !== undefined && !(typeof engine === "string" && ENGINE.test(engine))) continue;
    if (isolation !== undefined && !isSandboxIsolation(isolation)) continue;
    const parsed: SessionDataItem = {
      sessionId: item.sessionId,
      ...(engine !== undefined && { engine }),
      ...(isolation !== undefined && { isolation }),
      state: item.state,
      ...(isCount(item.bytes) && { bytes: item.bytes }),
      // Anything but a clear "no" protects the files.
      ...(item.busy !== undefined && item.busy !== false && { busy: true }),
    };
    // Listed twice: one that is in use protects the other.
    const key = copyKey(parsed);
    if (!items.get(key)?.busy) items.set(key, parsed);
  }
  const copies = parseCopies(raw.copies);
  return { items: [...items.values()], ...(isCount(raw.freeBytes) && { freeBytes: raw.freeBytes }), ...(copies && { copies }) };
}

/** The copies of repositories that can be read; undefined when there is no list. */
function parseCopies(raw: unknown): RepositoryCopy[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .slice(0, MAX_COPIES)
    .filter((copy): copy is { id: string; bytes?: unknown } => isObject(copy) && isUuid(copy.id))
    .map(({ id, bytes }) => ({ id, ...(isCount(bytes) && { bytes }) }));
}

/** Checks the body of `POST /api/worker/images/:id/log`. Keeps the end of a chunk that is too long. */
export function parseImageLogChunk(raw: unknown): ImageLogChunk | null {
  if (!isObject(raw) || !isIdentity(raw)) return null;
  if (!isCount(raw.seq) || raw.seq < 1 || typeof raw.text !== "string") return null;
  return { instanceId: raw.instanceId, seq: raw.seq, text: logTail(raw.text) };
}

const isIdentity = (raw: Record<string, unknown>): raw is WorkerIdentity & Record<string, unknown> =>
  typeof raw.instanceId === "string" && raw.instanceId.length > 0 && raw.instanceId.length <= 128;

/** The part of a build's log that is kept. */
export const logTail = (text: string): string =>
  (text.length > MAX_IMAGE_LOG_CHARS ? text.slice(-MAX_IMAGE_LOG_CHARS) : text).toWellFormed();
