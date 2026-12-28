// Runs in BoxLite micro-VMs. Design: docs/runtimes.md §6.
import type { SandboxProvider } from "@apex/provider";
import type { EngineProviderOptions } from "@apex/provider/engine";

import { standaloneParts } from "./parts.ts";
import { connectProvider } from "./provider.ts";

export { HELPER_ROLE, ROLE_LABEL } from "./helper.ts";

/** Rejects, with a message for a person, when sandboxes couldn't work. */
export function createBoxliteProvider(options: EngineProviderOptions): Promise<SandboxProvider> {
  return connectProvider(options, standaloneParts(options));
}
