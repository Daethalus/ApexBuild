// Runs in Docker or Podman containers. Design: docs/runtimes.md §3.
import type { WorkerCapabilities, WorkerEngine } from "@apex/protocol/worker-settings";
import type { SandboxProvider } from "@apex/provider";
import type { ContainerEngine, EngineProviderOptions } from "@apex/provider/engine";

export type Detected = {
  capabilities: WorkerCapabilities;
  /** The engine the setting chooses, when it answers. */
  engine: ContainerEngine | null;
};

/** What this machine can do. Never rejects. */
export async function detect(options: {
  engine: WorkerEngine;
  apexImage: string;
  env: Readonly<Record<string, string | undefined>>;
  log(...args: unknown[]): void;
}): Promise<Detected> {
  void options;
  const missing = { available: false, reason: "Not implemented yet." };
  return {
    capabilities: {
      platform: process.platform,
      arch: process.arch,
      docker: missing,
      podman: missing,
      sandbox: missing,
      gpu: missing,
    },
    engine: null,
  };
}

/** Rejects, with a message for a person, when runs couldn't work. */
export async function createContainerProvider(options: EngineProviderOptions): Promise<SandboxProvider> {
  void options;
  throw new Error("Not implemented yet.");
}
