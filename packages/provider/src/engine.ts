// Docker or Podman, as the providers that use one see it: its command line,
// which is nearly the same for both. `@apex/provider-container` implements it;
// tests use a fake. Design: docs/runtimes.md §3.
import { randomUUID } from "node:crypto";

import type { WorkerSettings } from "@apex/protocol/worker-settings";

export interface ContainerEngine {
  readonly name: "docker" | "podman";
  readonly version: string;
  /** The engine runs without root, so root in a container is this user. */
  readonly rootless: boolean;
  /**
   * What answers behind the client: Docker's client also drives Podman, through
   * its Docker-compatible socket. Absent: the same as `name`.
   */
  readonly server?: "docker" | "podman";
  /**
   * The engine runs in a virtual machine of its own (Docker Desktop, Podman on
   * macOS and Windows): this machine's files and loopback aren't its own.
   */
  readonly desktop?: boolean;
  /**
   * Run one command to its end, e.g. `["volume", "create", name]`: no shell, so
   * no quoting. Rejects with an `EngineError` when it exits with another code than 0.
   */
  run(args: readonly string[], options?: EngineRunOptions): Promise<{ stdout: string; stderr: string }>;
  /** Start one that streams, e.g. `run --interactive` or `logs --follow`. */
  start(args: readonly string[]): EngineProcess;
}

export type EngineRunOptions = {
  /** Written to the command, then closed. */
  input?: string | Uint8Array;
  /** Default 60 s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Every piece of stdout and stderr as it comes, e.g. a build's log. */
  onOutput?(text: string): void;
};

export interface EngineProcess {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  /** Settles once the command ended. Never rejects. */
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  kill(): void;
}

export class EngineError extends Error {
  readonly code: number | null;
  readonly stderr: string;
  constructor(message: string, code: number | null, stderr: string) {
    super(message);
    this.name = "EngineError";
    this.code = code;
    this.stderr = stderr;
  }
}

/** On every container, volume, network and image a worker makes. Both must match before it touches one. */
export const INSTALL_LABEL = "build.apex.install";
export const WORKER_LABEL = "build.apex.worker";

/**
 * On every container: which worker process made it. After a change of settings
 * two providers of one process live side by side, so a new one removes only the
 * containers of other processes. The value to use is `INSTANCE_ID`.
 */
export const INSTANCE_LABEL = "build.apex.instance";
/** This process. */
export const INSTANCE_ID: string = randomUUID().slice(0, 8);

/** On everything: what it is for. */
export const ROLE_LABEL = "build.apex.role";
export type EngineRole =
  /** A run's container. */
  | "run"
  /** A short container that works on volumes or tries something out. */
  | "helper"
  /** The container that brings runs to the worker, and its socket's volume. */
  | "relay"
  /** The container that tells how busy the GPUs are. */
  | "gpu"
  /** The volume with Node, the runner and the agent runtimes. */
  | "runtime"
  /** A worker's copies of repositories. */
  | "repository"
  /** A session's files, and the same packed. */
  | "session"
  | "archive"
  /** BoxLite's container, the volume with its images, and the one with its sessions' files. */
  | "sandbox-helper"
  | "sandbox-home"
  | "sandbox-files";

/** What the providers on an engine are created with. */
export type EngineProviderOptions = {
  engine: ContainerEngine;
  /** `HeartbeatResponse.installId` and `workerId`, for the labels and names. */
  installId: string;
  workerId: string;
  /** ApexBuild's own image: the source of the runner, the helpers and the default image. */
  apexImage: string;
  settings: WorkerSettings;
  /** Where this process reaches the server. Runs reach it through the worker. */
  backendUrl: string;
  /** What runners may inherit from, through provider-local's allowlist (model credentials, proxy settings). */
  env: Readonly<Record<string, string | undefined>>;
  /** Diagnostics, and every line the runners print. */
  log(...args: unknown[]): void;
  /**
   * Gives up making the provider: whatever it waits for ends, and it rejects
   * after it has cleaned up. Without meaning once there is a provider.
   */
  signal?: AbortSignal;
};
