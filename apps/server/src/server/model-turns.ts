// Which of an agent's models a run uses first. Models are tried by priority;
// those with the same one take turns (round robin), so that an agent's work is
// shared out over them. It is decided when the run is queued, for every
// priority: the ones after the first matter when the models before them fail
// before replying (`packages/runner/src/chain.ts`).
//
// A session stays with the model that wrote its last reply: another one has
// none of its prompt cached, and another runtime can't read its transcript
// (`transcripts.ts`). So turns are taken by new sessions and subagents, not by
// every message.
//
// The agent's row remembers whose turn it is. Write transactions run one at a
// time, so subagents started together get different models.
import { and, desc, eq, isNotNull } from "drizzle-orm";

import type { AgentRole } from "@apex/protocol/agents";
import type { AssignedAgent, AssignedRuntime } from "@apex/protocol/runner";

import type { Tx } from "./db/index.ts";
import { agents, directorAgents, runs } from "./db/schema.ts";

const keyOf = (runtime: AssignedRuntime) => `${runtime.id}/${runtime.model.id}`;

/**
 * `runtimes`, which are by priority, in the order a run tries them: of those
 * with the same priority first the one the session `continues` with, then the
 * one whose last turn is the longest ago. `turns` are the models that had one,
 * the latest last; the result's include the turns this run takes.
 */
export function takeTurns(
  runtimes: readonly AssignedRuntime[],
  turns: readonly string[],
  continues: (runtime: AssignedRuntime) => boolean
): { runtimes: AssignedRuntime[]; turns: string[] } {
  const ordered: AssignedRuntime[] = [];
  const taken: string[] = [];
  for (const group of Map.groupBy(runtimes, (runtime) => runtime.priority).values()) {
    // -1, and so first: it never had a turn.
    const lastTurn = (runtime: AssignedRuntime) => turns.indexOf(keyOf(runtime));
    const waiting = group.toSorted((a, b) => lastTurn(a) - lastTurn(b));
    const current = waiting.find(continues);
    ordered.push(...(current ? [current, ...waiting.filter((runtime) => runtime !== current)] : waiting));
    if (!current && group.length > 1) taken.push(keyOf(waiting[0]));
  }
  // Models the agent no longer has are forgotten.
  const known = new Set(runtimes.map(keyOf));
  return {
    runtimes: ordered,
    turns: [...turns.filter((key) => known.has(key) && !taken.includes(key)), ...taken],
  };
}

/** `agent` with its models in the order a new run of the session tries them. Takes their turns. */
export async function withModelTurns(
  tx: Tx,
  agent: AssignedAgent,
  role: AgentRole,
  sessionId: string
): Promise<AssignedAgent> {
  const priorities = agent.runtimes.map((runtime) => runtime.priority);
  if (new Set(priorities).size === priorities.length) return agent;

  const table = role === "director" ? directorAgents : agents;
  const [row] = await tx.select({ turns: table.modelTurns }).from(table).where(eq(table.id, agent.id));
  if (!row) return agent;
  // By name, as its runner reported what ran (`SessionRun`).
  const [last] = await tx
    .select({ runtime: runs.runtime, model: runs.model })
    .from(runs)
    .where(and(eq(runs.sessionId, sessionId), isNotNull(runs.model)))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  const { runtimes, turns } = takeTurns(
    agent.runtimes,
    row.turns,
    (runtime) => runtime.name === last?.runtime && runtime.model.name === last.model
  );
  if (turns.join() !== row.turns.join()) {
    await tx.update(table).set({ modelTurns: turns }).where(eq(table.id, agent.id));
  }
  return { ...agent, runtimes };
}
