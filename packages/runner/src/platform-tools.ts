// Platform tools as the agent runtimes see them: one `AgentTool` per spec the
// backend sent in the run assignment. Each call is forwarded to the backend,
// which validates it, checks permissions and executes it. The worker keeps no
// per-tool code.
import { randomUUID } from "node:crypto";

import type { AgentTool } from "@apex/agent";
import type { PlatformToolSpec } from "@apex/protocol/runner";

import type { Backend } from "./backend.ts";
import { redactText, redactToolInput } from "./redact.ts";

export function platformTools(specs: PlatformToolSpec[], backend: Backend): AgentTool[] {
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    async execute(input, signal) {
      // Reused on retries inside `callTool`, so a timed-out call is not run twice.
      const result = await backend.callTool(
        spec.name,
        { callId: randomUUID(), input: redactToolInput(input) },
        signal,
        // A tool that needs longer than 15 s says so.
        spec.timeoutMs
      );
      return { text: redactText(result.content), isError: result.isError };
    },
  }));
}
