// The time from which busy workers stop for an update is stored in UTC and shown in this browser's own.
const DAY = 24 * 60;

/** Minutes after midnight, UTC, as "HH:MM" here. `offset`: `Date.getTimezoneOffset()`. */
export function toLocalTime(minute: number, offset = new Date().getTimezoneOffset()): string {
  const local = (((minute - offset) % DAY) + DAY) % DAY;
  return `${String(Math.floor(local / 60)).padStart(2, "0")}:${String(local % 60).padStart(2, "0")}`;
}

/** The other way. Null for what isn't a time, like a field that is half filled in. */
export function toUtcMinute(time: string, offset = new Date().getTimezoneOffset()): number | null {
  const [, hours, minutes] = /^(\d{2}):(\d{2})/.exec(time) ?? [];
  if (hours === undefined || minutes === undefined) return null;
  return (((Number(hours) * 60 + Number(minutes) + offset) % DAY) + DAY) % DAY;
}
