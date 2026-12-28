// Runs in BoxLite micro-VMs. Design: docs/runtimes.md §6.
import type { SandboxProvider } from "@apex/provider";
import type { EngineProviderOptions } from "@apex/provider/engine";

/** Rejects, with a message for a person, when sandboxes couldn't work. */
export async function createBoxliteProvider(options: EngineProviderOptions): Promise<SandboxProvider> {
  void options;
  throw new Error("Not implemented yet.");
}
