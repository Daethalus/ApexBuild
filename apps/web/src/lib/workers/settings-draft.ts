// A worker's settings as its form has them: numbers are the text in the
// fields, empty for "no limit" and "never".
import type { SessionDataSettings, WorkerSettings, WorkerSettingsPatch } from "@apex/protocol/worker-settings";

type Texts = "slots" | "priority" | "defaultImage" | "cpus" | "memoryGb" | keyof SessionDataSettings;
export type SettingsDraft = Pick<WorkerSettings, "enabled" | "runtime" | "fullAccess" | "engine" | "sandbox" | "gpu" | "repositoryCopies"> &
  Record<Texts, string>;

const SESSION_DATA = ["compactAfterHours", "keepDays", "subagentKeepDays", "maxGb"] as const;

const text = (value: number | null) => (value === null ? "" : String(value));

export function draftOf(settings: WorkerSettings): SettingsDraft {
  const { enabled, runtime, fullAccess, engine, sandbox, gpu, slots, priority, defaultImage, cpus, memoryMib, repositoryCopies, sessionData } = settings;
  return {
    enabled,
    runtime,
    fullAccess,
    engine,
    sandbox,
    gpu,
    repositoryCopies,
    slots: String(slots),
    priority: String(priority),
    defaultImage: defaultImage ?? "",
    cpus: text(cpus),
    memoryGb: text(memoryMib === null ? null : Number((memoryMib / 1024).toFixed(3))),
    compactAfterHours: text(sessionData.compactAfterHours),
    keepDays: text(sessionData.keepDays),
    subagentKeepDays: text(sessionData.subagentKeepDays),
    maxGb: text(sessionData.maxGb),
  };
}

/** Null when empty. NaN for what is no number, which the settings' own check refuses with a message. */
function numberOf(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return /^\d*\.?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/** A number that can be below zero, also with the minus sign that text programs put in. */
const signedOf = (value: string) => {
  const [, minus, digits] = /^\s*([-\u2212]?)(.*)$/s.exec(value)!;
  const number = numberOf(digits) ?? Number.NaN;
  return minus && number ? -number : number;
};

/**
 * What saving `draft` changes; empty when nothing does. Without containers
 * there are no sandboxes and GPUs, with them no full access, and the fields that aren't shown stay as
 * they are.
 */
export function patchOf(settings: WorkerSettings, draft: SettingsDraft): WorkerSettingsPatch {
  const container = draft.runtime === "container";
  const memoryGb = numberOf(draft.memoryGb);
  const next: WorkerSettingsPatch = {
    enabled: draft.enabled,
    // An empty field is no number of runs either.
    slots: numberOf(draft.slots) ?? Number.NaN,
    priority: signedOf(draft.priority),
    runtime: draft.runtime,
    fullAccess: !container && draft.fullAccess,
    sandbox: container && draft.sandbox,
    gpu: container && draft.gpu,
    ...(container && {
      engine: draft.engine,
      defaultImage: draft.defaultImage.trim() || null,
      cpus: numberOf(draft.cpus),
      memoryMib: memoryGb === null ? null : Math.round(memoryGb * 1024),
      repositoryCopies: draft.repositoryCopies,
    }),
  };
  const changed = <T extends object>(from: T, to: Partial<T>) =>
    Object.fromEntries(Object.entries(to).filter(([name, value]) => value !== from[name as keyof T])) as Partial<T>;
  const sessionData = changed<SessionDataSettings>(
    settings.sessionData,
    // Without containers nothing is kept, so these aren't shown either.
    container ? Object.fromEntries(SESSION_DATA.map((name) => [name, numberOf(draft[name])])) : {}
  );
  const { sessionData: _, ...plain } = settings;
  return {
    ...changed<Omit<WorkerSettings, "sessionData">>(plain, next as Partial<typeof plain>),
    ...(Object.keys(sessionData).length > 0 && { sessionData }),
  };
}
