// Masks secret values in what a run sends out: its events, tool results,
// logs and the SDK transcript it saves. Values come from the assignment
// (`environmentVariables` and `modelSecrets`), because a sandboxed agent can
// legitimately print its own environment. A value set here is never printed
// by the runner itself.
import type { RunnerEventBody } from "@apex/protocol/runner";
import type { AgentSession, ChatTool } from "@apex/protocol/sessions";

let values: string[] = [];

/** Register the values to mask, longest first so a short one can't split a long one. */
export function setRedactionValues(next: Iterable<string>): void {
  values = [...new Set([...next].filter((value) => typeof value === "string" && value.length > 0))].sort(
    (a, b) => b.length - a.length
  );
}

export function redactText(text: string): string {
  let out = text;
  for (const value of values) out = out.split(value).join("***");
  return out;
}

/** Redact strings inside a JSON-like value (tool inputs and outputs). */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactDeep(item);
    }
    return out as T;
  }
  return value;
}

function redactTool(tool: ChatTool): ChatTool {
  return {
    ...tool,
    input: redactDeep(tool.input),
    ...(tool.output !== undefined && { output: redactDeep(tool.output) }),
    ...(tool.errorText !== undefined && { errorText: redactText(tool.errorText) }),
  };
}

function redactAgent(agent: AgentSession): AgentSession {
  return {
    ...agent,
    manager: { ...agent.manager, step: redactText(agent.manager.step) },
    ...(agent.branch && {
      branch: {
        ...agent.branch,
        lastCommit: {
          ...agent.branch.lastCommit,
          message: redactText(agent.branch.lastCommit.message),
        },
      },
    }),
  };
}

/** Mask every human-readable field of one runner event before it is sent or stored. */
export function redactEvent<T extends RunnerEventBody>(event: T): T {
  let safe: RunnerEventBody = event;
  switch (event.type) {
    case "text-delta":
    case "reasoning-delta":
      safe = { ...event, delta: redactText(event.delta) };
      break;
    case "tool-updated":
      safe = { ...event, tool: redactTool(event.tool) };
      break;
    case "agent-updated":
      safe = { ...event, agent: redactAgent(event.agent) };
      break;
    case "message-start":
      safe = {
        ...event,
        ...(event.sources && {
          sources: event.sources.map((source) => ({
            title: redactText(source.title),
            href: redactText(source.href),
          })),
        }),
      };
      break;
    case "session-title":
      safe = { ...event, title: redactText(event.title) };
      break;
    case "run-finished":
      safe = {
        ...event,
        ...(event.error !== undefined && { error: redactText(event.error) }),
      };
      break;
  }
  return safe as T;
}
