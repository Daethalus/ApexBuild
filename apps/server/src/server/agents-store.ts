// Registered agents, in the `agents` table.
//
// Agents belong to one member of one workspace: a
// member sees and edits only their own, and the runs of their sessions only
// ever use their agents, with their model secrets. Every query here filters
// by both the workspace and the owner.
//
// Writes run in a transaction, so one at a time. That keeps the default-manager invariant simple: whenever a member
// has at least one manager, exactly one of theirs is the default
// (`ensureDefaultManager` runs at the end of every write). Agents are only
// read by runs, which never lock them.
import { and, asc, desc, eq, type SQL, sql } from "drizzle-orm";

import {
  AGENT_LIMITS,
  type AgentDefinition,
  type WorkspaceAgentRole,
  type RuntimeInfo,
} from "@apex/protocol/agents";
import type { AssignedAgent } from "@apex/protocol/runner";

import { isLocalMode } from "./config.ts";
import { db, isUniqueViolation, isUuid, type Tx } from "./db/index.ts";
import { type AgentRow, agents } from "./db/schema.ts";
import { getRuntimes, parseChain, resolveChain } from "./runtimes.ts";

/** A bad request to the agents API, with its HTTP status. */
export class AgentError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "AgentError";
  }
}

const ROLES: WorkspaceAgentRole[] = ["manager", "worker"];

/** An agent's owner: the member, in the workspace. */
export type AgentOwner = { workspaceId: string; userId: string };

/** The rows of `owner`'s agents. */
const ownedBy = (owner: AgentOwner): SQL =>
  and(eq(agents.workspaceId, owner.workspaceId), eq(agents.userId, owner.userId))!;

const toDefinition = (row: AgentRow, catalog: RuntimeInfo[]): AgentDefinition => ({
  id: row.id,
  // Only agents with an owner are ever read (`ownedBy`).
  userId: row.userId ?? "",
  name: row.name,
  description: row.description,
  role: row.role,
  instructions: row.instructions,
  runtimes: row.runtimes,
  isDefault: row.isDefault,
  fullAccess: row.fullAccess && isLocalMode(),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  issues: resolveChain(row.runtimes, catalog).issues,
});

/**
 * A member's agents, optionally of one role: the default manager first, then
 * managers, then workers, by name.
 */
export async function listAgents(owner: AgentOwner, role?: WorkspaceAgentRole): Promise<AgentDefinition[]> {
  const [catalog, rows] = await Promise.all([
    getRuntimes(),
    db()
      .select()
      .from(agents)
      .where(and(ownedBy(owner), role ? eq(agents.role, role) : undefined))
      .orderBy(desc(agents.isDefault), asc(agents.role), asc(sql`lower(${agents.name})`)),
  ]);
  return rows.map((row) => toDefinition(row, catalog));
}

/** One of the member's agents; `null` for anyone else's. */
export async function getAgent(id: string, owner: AgentOwner): Promise<AgentDefinition | null> {
  if (!isUuid(id)) return null;
  const [[row], catalog] = await Promise.all([
    db().select().from(agents).where(and(eq(agents.id, id), ownedBy(owner))),
    getRuntimes(),
  ]);
  return row ? toDefinition(row, catalog) : null;
}

/**
 * Whether the agent's runs are unguarded right now: the user turned it on and
 * this is their own computer.
 */
export async function hasFullAccess(tx: Tx, agentId: string): Promise<boolean> {
  if (!isLocalMode() || !isUuid(agentId)) return false;
  const [row] = await tx.select({ fullAccess: agents.fullAccess }).from(agents).where(eq(agents.id, agentId));
  return row?.fullAccess === true;
}

/**
 * Who writes an agent. `browser`: a signed-in browser session, the only one
 * that may turn on full access or change an agent that has it. Everyone else
 * (API keys, MCP clients, platform tools) may be an agent.
 */
export type AgentWriter = { browser: boolean };

const NOT_BROWSER: AgentWriter = { browser: false };

/**
 * Create an agent for the member from a `CreateAgentRequest` body. Throws
 * `AgentError` on bad input.
 */
export async function createAgent(
  body: unknown,
  owner: AgentOwner,
  writer: AgentWriter = NOT_BROWSER
): Promise<AgentDefinition> {
  const catalog = await getRuntimes();
  const input = parseInput(body, null, catalog, writer);
  const agent = await writeAgents(async (tx) => {
    if (input.isDefault) await clearDefault(tx, owner);
    const [row] = await tx
      .insert(agents)
      .values({ ...input, workspaceId: owner.workspaceId, userId: owner.userId })
      .returning({ id: agents.id });
    return row.id;
  }, catalog, owner);
  return agent!;
}

/**
 * Apply an `UpdateAgentRequest` body to one of the member's agents. `null` if
 * they have no such agent. Throws `AgentError` on bad input.
 */
export async function updateAgent(
  id: string,
  body: unknown,
  owner: AgentOwner,
  writer: AgentWriter = NOT_BROWSER
): Promise<AgentDefinition | null> {
  if (!isUuid(id)) return null;
  const catalog = await getRuntimes();
  return writeAgents(async (tx) => {
    const [current] = await tx.select().from(agents).where(and(eq(agents.id, id), ownedBy(owner)));
    if (!current) return null;
    const input = parseInput(body, current, catalog, writer);
    if (input.isDefault && !current.isDefault) await clearDefault(tx, owner);
    await tx
      .update(agents)
      .set({ ...input, updatedAt: sql`now()` })
      .where(eq(agents.id, id));
    return id;
  }, catalog, owner);
}

/**
 * Delete one of the member's agents. Their sessions that used it switch to
 * their default manager on the next run; runs already started keep the
 * configuration they got. If it was the default, their oldest other manager
 * becomes the default.
 */
export async function deleteAgent(id: string, owner: AgentOwner): Promise<boolean> {
  if (!isUuid(id)) return false;
  const catalog = await getRuntimes();
  let deleted = false;
  await writeAgents(async (tx) => {
    const rows = await tx.delete(agents).where(and(eq(agents.id, id), ownedBy(owner))).returning({ id: agents.id });
    deleted = rows.length > 0;
    return null;
  }, catalog, owner);
  return deleted;
}

export type ManagerForRun =
  | { ok: true; agent: AssignedAgent }
  | { ok: false; status: number; error: string };

/** The error when a session has no user to take agents from (their account was deleted). */
const NO_OWNER = "This conversation belongs to no member any more, so it has no agents to run.";

/**
 * The manager agent to run a session's next reply with, as part of `tx`: one
 * of `owner`'s (the session's user; `null` when their account was deleted).
 * `requestedId` if given (it must be theirs, be a manager and be able to
 * run), otherwise the first of their managers that can run among the
 * session's previous one, their default and the rest, oldest first.
 */
export async function managerForRun(
  tx: Tx,
  requestedId: unknown,
  previousId: string | null,
  owner: { workspaceId: string; userId: string | null }
): Promise<ManagerForRun> {
  if (!owner.userId) return { ok: false, status: 409, error: NO_OWNER };
  const mine = ownedBy({ workspaceId: owner.workspaceId, userId: owner.userId });
  const catalog = await getRuntimes(tx);
  if (requestedId !== undefined) {
    if (!isUuid(requestedId)) return { ok: false, status: 400, error: "Unknown agent." };
    const [row] = await tx.select().from(agents).where(and(eq(agents.id, requestedId), mine));
    if (!row) {
      return {
        ok: false,
        status: 400,
        error: "That agent isn't one of yours (or no longer exists). Pick one of your managers.",
      };
    }
    if (row.role !== "manager") {
      return {
        ok: false,
        status: 400,
        error: `"${row.name}" is a worker agent. Sessions run manager agents.`,
      };
    }
    const assigned = assign(row, catalog);
    if (!assigned) {
      return {
        ok: false,
        status: 400,
        error: `"${row.name}" can't run: none of its runtimes is available. Fix it in Agents.`,
      };
    }
    return { ok: true, agent: assigned };
  }

  const managers = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.role, "manager"), mine))
    .orderBy(desc(agents.isDefault), asc(agents.createdAt), asc(agents.id));
  const previous = managers.filter((m) => m.id === previousId);
  for (const row of [...previous, ...managers.filter((m) => m.id !== previousId)]) {
    const assigned = assign(row, catalog);
    if (assigned) return { ok: true, agent: assigned };
  }
  return {
    ok: false,
    status: 409,
    error: managers.length
      ? "None of your manager agents can run. Fix one in Agents."
      : "You have no manager agent yet. Create one in Agents.",
  };
}

/** The agent as a run gets it, or `null` if none of its runtimes is available. */
export function assign(row: AgentRow, catalog: RuntimeInfo[]): AssignedAgent | null {
  const { runtimes } = resolveChain(row.runtimes, catalog);
  if (!runtimes.length) return null;
  return {
    id: row.id,
    name: row.name,
    instructions: row.instructions,
    runtimes,
  };
}

export type AgentForRun =
  | { ok: true; agent: AssignedAgent }
  | { ok: false; error: string };

/**
 * The agent a workflow node names by exact id, as part of `tx`: one of the
 * workflow's executor's (`owner`). Unlike `managerForRun`, any role may be
 * picked: a node may run a manager or a worker agent. The error names the
 * agent when it can't run.
 */
export async function agentForRun(
  tx: Tx,
  agentId: string,
  owner: AgentOwner
): Promise<AgentForRun> {
  const catalog = await getRuntimes(tx);
  if (!isUuid(agentId)) return { ok: false, error: "Unknown agent." };
  const [row] = await tx.select().from(agents).where(and(eq(agents.id, agentId), ownedBy(owner)));
  if (!row) {
    return {
      ok: false,
      error: "That agent isn't one of the executor's (or no longer exists). Pick one of the executor's agents.",
    };
  }
  const assigned = assign(row, catalog);
  if (!assigned) {
    return {
      ok: false,
      error: `"${row.name}" can't run: none of its runtimes is available. Fix it in Agents.`,
    };
  }
  return { ok: true, agent: assigned };
}

export type WorkerAgentForRun =
  | { ok: true; agent: AssignedAgent; row: AgentRow }
  | { ok: false; error: string };

/**
 * The member's first worker agent (oldest, by creation) that can run, for
 * work the platform starts on its own in their session: fixing a pull
 * request's merge conflicts. Null when there is none.
 */
export async function firstWorkerAgentFor(
  tx: Tx,
  owner: { workspaceId: string; userId: string | null }
): Promise<{ agent: AssignedAgent; row: AgentRow } | null> {
  if (!owner.userId) return null;
  const catalog = await getRuntimes(tx);
  const workers = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.role, "worker"), ownedBy({ workspaceId: owner.workspaceId, userId: owner.userId })))
    .orderBy(asc(agents.createdAt), asc(agents.id));
  for (const row of workers) {
    const agent = assign(row, catalog);
    if (agent) return { agent, row };
  }
  return null;
}

/**
 * The worker agents a manager names by id or case-insensitive name, as
 * subagent runs get them, in the order of `refs`: the agents of the session's
 * user (`owner`), whose model secrets the subagents run with. Each error
 * lists the agents that could be used instead.
 */
export async function workerAgentsForRun(
  tx: Tx,
  refs: unknown[],
  owner: { workspaceId: string; userId: string | null }
): Promise<WorkerAgentForRun[]> {
  const catalog = await getRuntimes(tx);
  const workers = owner.userId
    ? await tx
        .select()
        .from(agents)
        .where(and(eq(agents.role, "worker"), ownedBy({ workspaceId: owner.workspaceId, userId: owner.userId })))
        .orderBy(asc(agents.createdAt), asc(agents.id))
    : [];
  return refs.map((ref) => workerAgentFor(ref, workers, catalog));
}

function workerAgentFor(ref: unknown, workers: AgentRow[], catalog: RuntimeInfo[]): WorkerAgentForRun {
  if (typeof ref !== "string" || !ref.trim()) {
    return { ok: false, error: "`agent` must be a worker agent id or name." };
  }
  const value = ref.trim();
  const row = workers.find(
    (candidate) =>
      candidate.id === value || candidate.name.toLowerCase() === value.toLowerCase()
  );
  if (!row) {
    const available = workers.length
      ? workers.map((w) => `"${w.name}"`).join(", ")
      : "the user of this session has no worker agents yet";
    return {
      ok: false,
      error: `No worker agent "${value}" among this session's user's agents (available: ${available}).`,
    };
  }
  const agent = assign(row, catalog);
  if (!agent) {
    return {
      ok: false,
      error: `"${row.name}" can't run: none of its runtimes is available. Fix it in Agents.`,
    };
  }
  return { ok: true, agent, row };
}

/**
 * Run `write` in a transaction, then restore the
 * default manager invariant. `write` returns the id of the agent to read back
 * (the default may have moved to it), or `null`.
 */
async function writeAgents(
  write: (tx: Tx) => Promise<string | null>,
  catalog: RuntimeInfo[],
  owner: AgentOwner
): Promise<AgentDefinition | null> {
  try {
    return await db().transaction(async (tx) => {
      const id = await write(tx);
      await ensureDefaultManager(tx, owner);
      if (!id) return null;
      const [row] = await tx.select().from(agents).where(eq(agents.id, id));
      return row ? toDefinition(row, catalog) : null;
    });
  } catch (err) {
    // `agents_owner_name_idx`: a member's agent names are unique, ignoring case.
    if (isUniqueViolation(err)) {
      throw new AgentError("You already have an agent with this name.", 409);
    }
    throw err;
  }
}

async function clearDefault(tx: Tx, owner: AgentOwner) {
  await tx.update(agents).set({ isDefault: false }).where(and(eq(agents.isDefault, true), ownedBy(owner)));
}

/** Make the member's oldest manager their default if none of their agents is. */
async function ensureDefaultManager(tx: Tx, owner: AgentOwner) {
  const [current] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.isDefault, true), ownedBy(owner)));
  if (current) return;
  const [oldest] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.role, "manager"), ownedBy(owner)))
    .orderBy(asc(agents.createdAt), asc(agents.id))
    .limit(1);
  if (oldest) await tx.update(agents).set({ isDefault: true }).where(eq(agents.id, oldest.id));
}

type AgentInput = Pick<
  AgentRow,
  "name" | "description" | "role" | "instructions" | "runtimes" | "isDefault" | "fullAccess"
>;

const fail = (message: string): never => {
  throw new AgentError(message, 400);
};

/**
 * Validate a create (`current` is `null`) or update body. Updates may leave
 * fields out to keep their current value.
 */
function parseInput(
  body: unknown,
  current: AgentRow | null,
  catalog: RuntimeInfo[],
  writer: AgentWriter
): AgentInput {
  if (typeof body !== "object" || body === null || Array.isArray(body)) fail("Invalid JSON body.");
  const b = body as Record<string, unknown>;
  const has = (key: string) => b[key] !== undefined;
  if (!current) {
    for (const key of ["name", "role", "runtimes"]) {
      if (!has(key)) fail(`\`${key}\` is required.`);
    }
  }

  const fullAccess = parseFullAccess(b.fullAccess, current, writer);
  const name = has("name")
    ? oneLine(b.name, "name", AGENT_LIMITS.name, true)
    : current!.name;
  const description = has("description")
    ? oneLine(b.description, "description", AGENT_LIMITS.description, false)
    : (current?.description ?? "");
  const role = has("role") ? parseRole(b.role) : current!.role;
  const instructions = has("instructions")
    ? parseInstructions(b.instructions)
    : (current?.instructions ?? "");
  let runtimes = current?.runtimes ?? [];
  if (has("runtimes")) {
    const chain = parseChain(b.runtimes, AGENT_LIMITS.runtimes, catalog);
    runtimes = typeof chain === "string" ? fail(chain) : chain;
  }

  if (has("isDefault") && typeof b.isDefault !== "boolean") fail("`isDefault` must be a boolean.");
  const wantsDefault = b.isDefault as boolean | undefined;
  if (wantsDefault && role !== "manager") fail("Only a manager agent can be the default.");
  if (wantsDefault === false && current?.isDefault && role === "manager") {
    fail("This is the default manager. Make another manager the default instead.");
  }
  // A default manager that becomes a worker hands the default on (see `ensureDefaultManager`).
  const isDefault = role === "manager" && (wantsDefault ?? current?.isDefault ?? false);

  return { name, description, role, instructions, runtimes, isDefault, fullAccess };
}

/**
 * The full access an agent has after this write. An agent that has it can't be
 * changed at all without a browser session: whoever writes its instructions
 * decides what it does.
 */
function parseFullAccess(value: unknown, current: AgentRow | null, writer: AgentWriter): boolean {
  if (value !== undefined && typeof value !== "boolean") fail("`fullAccess` must be a boolean.");
  if (!isLocalMode()) {
    if (value) throw new AgentError("Agents can have full access only in the desktop app.", 403);
    // A value left from `local` mode ends with the first edit.
    return false;
  }
  if (!writer.browser) {
    if (current?.fullAccess) {
      throw new AgentError(
        `"${current.name}" has full access to this computer, so only the user can change it, in Agents.`,
        403
      );
    }
    if (value) throw new AgentError("Only the user can give an agent full access, in Agents.", 403);
  }
  return (value as boolean | undefined) ?? current?.fullAccess ?? false;
}

/** A single-line text field: whitespace collapsed, trimmed. */
function oneLine(value: unknown, key: string, max: number, required: boolean): string {
  if (typeof value !== "string") return fail(`\`${key}\` must be a string.`);
  const text = value.replace(/\s+/g, " ").trim();
  if (required && !text) fail(`\`${key}\` can't be empty.`);
  if (text.length > max) fail(`\`${key}\` is too long (at most ${max} characters).`);
  return text;
}

function parseRole(value: unknown): WorkspaceAgentRole {
  return ROLES.includes(value as WorkspaceAgentRole)
    ? (value as WorkspaceAgentRole)
    : fail("`role` must be \"manager\" or \"worker\".");
}

/** Optional: empty means the agent has none, and runs get only the environment text. */
function parseInstructions(value: unknown): string {
  if (typeof value !== "string") return fail("`instructions` must be a string.");
  // No U+0000 in stored text.
  const text = value.replaceAll("\u0000", "").trim();
  if (text.length > AGENT_LIMITS.instructions) {
    fail(`\`instructions\` is too long (at most ${AGENT_LIMITS.instructions} characters).`);
  }
  return text;
}
