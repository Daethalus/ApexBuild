// The image a workspace chose for its runs (docs/runtimes.md §4), for Workspace
// settings → Image. How the workers get it is `worker-images.ts`.
import { randomInt } from "node:crypto";
import path from "node:path";

import { and, eq, gt, isNotNull, lte, sql } from "drizzle-orm";

import { isBranchName } from "@apex/protocol/git";
import { IMAGE_REFERENCE } from "@apex/protocol/worker-settings";
import type { ImageSource, WorkerImage, WorkspaceImage } from "@apex/protocol/workspace-image";

import { ago, db, type Tx } from "./db/index.ts";
import {
  externalWorkers,
  repositories,
  workerImageLogs,
  workerImages,
  workers,
  workerSettings,
  type WorkspaceImageRow,
  workspaceImages,
} from "./db/schema.ts";
import { readableRepository } from "./git-store.ts";
import { nextRebuildAt, parseRebuildSchedule } from "./rebuild-schedule.ts";
import { signal } from "./signals.ts";
import { imageStates, wantedSource } from "./worker-images.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";
import { servesWorkspace } from "./worker-organizations.ts";
import { toSettings } from "./worker-settings-store.ts";
import { WorkspaceImageError } from "./workspace-image-error.ts";

const invalid = (message: string) => new WorkspaceImageError(message, 400);
/** Schedules handled per sweep. */
const MAX_DUE_PER_SWEEP = 20;

const MAX_PATH_CHARS = 255;
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

const newImageId = () => `img_${Array.from({ length: 20 }, () => ID_CHARS[randomInt(ID_CHARS.length)]).join("")}`;

/** A path inside the repository, in its shortest form; "." is the repository itself. */
function repositoryPath(value: unknown, what: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) throw invalid(`${what} is missing.`);
  if (raw.length > MAX_PATH_CHARS) throw invalid(`${what} can have at most ${MAX_PATH_CHARS} characters.`);
  if (/[\p{Cc}\\]/u.test(raw)) throw invalid(`${what} can't contain backslashes or control characters.`);
  if (raw.startsWith("/") || raw.split("/").includes("..")) {
    throw invalid(`${what} must be a path inside the repository, without "..".`);
  }
  const short = path.posix.normalize(raw).replace(/\/+$/, "");
  // It would read as an option.
  if (short.startsWith("-")) throw invalid(`${what} can't start with a dash.`);
  return short;
}

/** Checks the body of `PUT /api/workspaces/:workspace/image`. The repository isn't looked up yet. */
export function parseImageSource(body: unknown): ImageSource {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid("The image must be an object.");
  const { kind, ...rest } = body as Record<string, unknown>;
  const only = (...names: string[]) => {
    const other = Object.keys(rest).find((name) => !names.includes(name));
    if (other) throw invalid(`An image of this kind has no "${other}".`);
  };
  if (kind === "default") {
    only();
    return { kind };
  }
  if (kind === "registry") {
    only("image");
    const image = typeof rest.image === "string" ? rest.image.trim() : "";
    if (!IMAGE_REFERENCE.test(image)) throw invalid("That isn't a valid image name, like node:24 or ghcr.io/acme/agents:3.");
    return { kind, image };
  }
  if (kind === "dockerfile") {
    only("repository", "dockerfile", "context", "branch");
    if (typeof rest.repository !== "string" || !rest.repository) throw invalid("Choose the Dockerfile's repository.");
    const dockerfile = repositoryPath(rest.dockerfile, "The Dockerfile's path");
    if (dockerfile === ".") throw invalid("The Dockerfile's path must name a file.");
    const branch = rest.branch ?? null;
    if (branch !== null && !isBranchName(branch)) {
      throw invalid("That isn't a valid git branch name, e.g. main or release/2.0.");
    }
    return { kind, repository: rest.repository, dockerfile, context: repositoryPath(rest.context, "The folder"), branch };
  }
  throw invalid("kind must be default, registry or dockerfile.");
}

/** The online workers that take the workspace's runs and can use an image of its own. */
async function workersWith(workspaceId: string, image: WorkspaceImageRow): Promise<WorkerImage[]> {
  if (!image.imageId) return [];
  const online = await db()
    .select({ id: workers.id, settings: workerSettings })
    .from(workers)
    .leftJoin(externalWorkers, eq(externalWorkers.id, workers.id))
    .leftJoin(workerSettings, eq(workerSettings.workerId, workers.id))
    .where(
      and(gt(workers.lastSeenAt, ago(WORKER_LEASE_MS)), servesWorkspace(externalWorkers.organizationId, workspaceId))
    )
    .orderBy(workers.id);
  const states = await imageStates(db(), image.imageId);
  return online
    .filter(({ settings }) => {
      const { enabled, runtime } = toSettings(settings).value;
      return enabled && runtime === "container";
    })
    .map(({ id }) => {
      const row = states.get(id);
      return {
        workerId: id,
        state: row?.state ?? "queued",
        error: row?.error ?? null,
        commit: row?.commit ?? null,
        sizeBytes: row?.sizeBytes ?? null,
        updatedAt: (row?.updatedAt ?? image.updatedAt).toISOString(),
      };
    });
}

export async function getWorkspaceImage(workspaceId: string): Promise<WorkspaceImage> {
  const [found] = await db()
    .select({ row: workspaceImages, repository: repositories.name })
    .from(workspaceImages)
    .leftJoin(repositories, eq(repositories.id, workspaceImages.repositoryId))
    .where(eq(workspaceImages.workspaceId, workspaceId));
  if (!found) {
    return { source: { kind: "default" }, id: null, updatedAt: null, schedule: null, nextRebuildAt: null, workers: [] };
  }
  const { row, repository } = found;
  return {
    source: wantedSource(row, repository) ?? { kind: "default" },
    id: row.imageId,
    updatedAt: row.updatedAt.toISOString(),
    schedule: row.schedule,
    nextRebuildAt: row.nextRebuildAt?.toISOString() ?? null,
    workers: await workersWith(workspaceId, row),
  };
}

async function storedImage(tx: Tx, workspaceId: string): Promise<WorkspaceImageRow | undefined> {
  const [row] = await tx.select().from(workspaceImages).where(eq(workspaceImages.workspaceId, workspaceId));
  return row;
}

/** A time later than the workspace's last version, by which the newer of two images is told. */
const nextVersionAt = (last: WorkspaceImageRow | undefined) =>
  new Date(Math.max(Date.now(), (last?.updatedAt.getTime() ?? 0) + 1));

/** Save the workspace's choice, which is a new version of its image even when it is the same. */
export async function setWorkspaceImage(workspaceId: string, userId: string, body: unknown): Promise<WorkspaceImage> {
  const source = parseImageSource(body);
  // May ask GitHub for a token, so not in the transaction.
  const repository =
    source.kind === "dockerfile" ? await readableRepository(workspaceId, userId, source.repository) : null;
  await db().transaction(async (tx) => {
    if (repository) {
      const [still] = await tx
        .select({ id: repositories.id })
        .from(repositories)
        .where(eq(repositories.id, repository.id));
      if (!still) throw new WorkspaceImageError(`The repository ${repository.name} was just removed.`, 409);
    }
    const last = await storedImage(tx, workspaceId);
    const schedule = last?.schedule;
    const row = {
      kind: source.kind,
      image: source.kind === "registry" ? source.image : null,
      repositoryId: repository?.id ?? null,
      dockerfile: source.kind === "dockerfile" ? source.dockerfile : null,
      context: source.kind === "dockerfile" ? source.context : null,
      branch: source.kind === "dockerfile" ? source.branch : null,
      imageId: source.kind === "default" ? null : newImageId(),
      savedBy: userId,
      updatedAt: nextVersionAt(last),
      fresh: false,
      nextRebuildAt: schedule && source.kind !== "default" ? nextRebuildAt(schedule, new Date()) : null,
    };
    await tx
      .insert(workspaceImages)
      .values({ workspaceId, ...row })
      .onConflictDoUpdate({ target: workspaceImages.workspaceId, set: row });
    if (source.kind === "default") {
      // Nobody needs the others any more, not even until something is ready.
      await tx.delete(workerImages).where(eq(workerImages.workspaceId, workspaceId));
    }
    // Runs that waited for the image before may start with this one.
    await signal(tx, { topic: "dispatch", type: "workers" });
  });
  return getWorkspaceImage(workspaceId);
}

/** Pull or build the workspace's image again, as a new version. */
export async function rebuildWorkspaceImage(workspaceId: string): Promise<WorkspaceImage> {
  await db().transaction(async (tx) => {
    const row = await ownImage(tx, workspaceId);
    await tx
      .update(workspaceImages)
      .set({ imageId: newImageId(), updatedAt: nextVersionAt(row), fresh: false })
      .where(eq(workspaceImages.workspaceId, workspaceId));
  });
  return getWorkspaceImage(workspaceId);
}

/** The row of a workspace that chose an image. The default one is each worker's own business. */
async function ownImage(tx: Tx, workspaceId: string): Promise<WorkspaceImageRow> {
  const row = await storedImage(tx, workspaceId);
  if (!row || row.kind === "default") {
    throw new WorkspaceImageError("The workspace uses the default image, so there is nothing to rebuild.", 409);
  }
  return row;
}

/** Say when new versions are made by themselves, or with `{ schedule: null }` that none are. Makes none now. */
export async function setRebuildSchedule(workspaceId: string, body: unknown): Promise<WorkspaceImage> {
  const schedule = parseRebuildSchedule(body);
  await db().transaction(async (tx) => {
    await ownImage(tx, workspaceId);
    await tx
      .update(workspaceImages)
      .set({ schedule, nextRebuildAt: schedule && nextRebuildAt(schedule, new Date()) })
      .where(eq(workspaceImages.workspaceId, workspaceId));
  });
  return getWorkspaceImage(workspaceId);
}

/**
 * Make the versions that are due, from scratch: with its cache a build would take
 * over what its commands downloaded the last time. The run sweeper calls this
 * every second. Times that passed while the server was off count once.
 */
export async function sweepScheduledRebuilds(): Promise<void> {
  const isDue = and(isNotNull(workspaceImages.imageId), lte(workspaceImages.nextRebuildAt, sql`now()`));
  const due = await db()
    .select({ workspaceId: workspaceImages.workspaceId })
    .from(workspaceImages)
    .where(isDue)
    .limit(MAX_DUE_PER_SWEEP);
  for (const { workspaceId } of due) {
    try {
      await db().transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(workspaceImages)
          .where(and(eq(workspaceImages.workspaceId, workspaceId), isDue));
        // Somebody just changed it.
        if (!row?.schedule) return;
        await tx
          .update(workspaceImages)
          .set({
            imageId: newImageId(),
            updatedAt: nextVersionAt(row),
            fresh: true,
            nextRebuildAt: nextRebuildAt(row.schedule, new Date()),
          })
          .where(eq(workspaceImages.workspaceId, workspaceId));
      });
    } catch (err) {
      console.error(`[images] The scheduled rebuild for workspace ${workspaceId} failed:`, err);
    }
  }
}

/** The end of the log of the current image's latest build on a worker; empty while there is none. */
export async function workspaceImageLog(workspaceId: string, workerId: string): Promise<string> {
  const [row] = await db()
    .select({ text: workerImageLogs.text })
    .from(workspaceImages)
    .innerJoin(workerImageLogs, eq(workerImageLogs.imageId, workspaceImages.imageId))
    .where(and(eq(workspaceImages.workspaceId, workspaceId), eq(workerImageLogs.workerId, workerId)));
  return row?.text ?? "";
}
