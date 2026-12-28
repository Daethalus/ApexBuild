// Runs in Docker or Podman containers. Design: docs/runtimes.md §3.
import type { WorkerCapabilities, WorkerEngine } from "@apex/protocol/worker-settings";
import type { SandboxProvider } from "@apex/provider";
import type { ContainerEngine, EngineProviderOptions } from "@apex/provider/engine";

export type Detected = {
  capabilities: WorkerCapabilities;
  /** The engine the setting chooses, when it answers. */
  engine: ContainerEngine | null;
  /** ApexBuild's own image, for `EngineProviderOptions.apexImage`. */
  apexImage: string;
};

/** What this machine can do. Never rejects. */
export async function detect(options: {
  engine: WorkerEngine;
  /** `APEX_IMAGE`. Null: found by itself (docs/runtimes.md §3). */
  apexImage: string | null;
  /** The version of a released build; null in a checkout. */
  release: string | null;
  env: Readonly<Record<string, string | undefined>>;
  log(...args: unknown[]): void;
}): Promise<Detected> {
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
    apexImage: options.apexImage ?? "apexbuild:dev",
  };
}

/** Rejects, with a message for a person, when runs couldn't work. */
export async function createContainerProvider(options: EngineProviderOptions): Promise<SandboxProvider> {
  void options;
  throw new Error("Not implemented yet.");
}
