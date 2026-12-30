// When a workspace's image is made again by itself: a part of the form on
// Workspace → Image, and what members read of it.
import { SettingsGroup, SettingsRow } from "@/components/settings/settings-page";
import { Toggle } from "@/components/settings/toggle";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { RebuildSchedule, WorkspaceImage } from "@apex/protocol/workspace-image";

/** In the order of a week that starts on Monday; `day` is the schedule's number. */
const WEEK = [
  { day: 1, name: "Monday" },
  { day: 2, name: "Tuesday" },
  { day: 3, name: "Wednesday" },
  { day: 4, name: "Thursday" },
  { day: 5, name: "Friday" },
  { day: 6, name: "Saturday" },
  { day: 0, name: "Sunday" },
] as const;

const ownTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** What turning it on proposes: every night, by the clock of whoever does. */
const everyNight = (): RebuildSchedule => ({ time: "03:00", days: [0, 1, 2, 3, 4, 5, 6], timeZone: ownTimeZone() });

export const sameSchedule = (a: RebuildSchedule | null, b: RebuildSchedule | null) =>
  a === b || (!!a && !!b && a.time === b.time && a.timeZone === b.timeZone && a.days.join() === b.days.join());

export function scheduleProblem(schedule: RebuildSchedule | null): string | null {
  if (schedule && !schedule.time) return "Enter the time of the scheduled rebuild.";
  if (schedule && !schedule.days.length) return "Choose at least one day for the scheduled rebuild.";
  return null;
}

/** "Every day at 03:00 (Europe/Berlin)" */
function describeSchedule({ time, days, timeZone }: RebuildSchedule): string {
  const chosen = WEEK.filter(({ day }) => days.includes(day));
  const when =
    chosen.length === 7
      ? "Every day"
      : days.join() === "1,2,3,4,5"
        ? "Monday to Friday"
        : chosen.map(({ name }) => (chosen.length > 2 ? name.slice(0, 3) : name)).join(", ");
  return `${when} at ${time} (${timeZone})`;
}

/** The next time, by the clocks the schedule goes by. */
function formatNext(at: string, timeZone: string): string {
  const format = (zone?: string) =>
    new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
      timeZone: zone,
    }).format(new Date(at));
  try {
    return format(timeZone);
  } catch {
    // The server knows a zone that this browser doesn't.
    return format();
  }
}

export function RebuildScheduleFields({
  schedule,
  stored,
  pulls,
  disabled,
  onChange,
}: {
  schedule: RebuildSchedule | null;
  /** What is saved, which `schedule` may differ from. */
  stored: Pick<WorkspaceImage, "schedule" | "nextRebuildAt">;
  pulls: boolean;
  disabled: boolean;
  onChange: (schedule: RebuildSchedule | null) => void;
}) {
  const next = sameSchedule(schedule, stored.schedule) ? stored.nextRebuildAt : null;
  const zones = schedule ? [...new Set([schedule.timeZone, ownTimeZone(), "UTC"])] : [];
  const items = zones.map((zone) => ({ value: zone, label: zone.replaceAll("_", " ") }));
  return (
    <SettingsGroup title="Scheduled rebuild">
      <div className="py-4">
        <Toggle
          checked={schedule !== null}
          description={
            pulls
              ? "Pulls the image again at a set time, such as every night, for a new version with the same name."
              : "Builds the image from scratch at a set time, such as every night: with the newest base image, and without the build cache. That keeps what the Dockerfile clones, installs or builds ahead for agents up to date."
          }
          disabled={disabled}
          id="image-schedule"
          label="Rebuild on a schedule"
          note={schedule && next && `Next: ${formatNext(next, schedule.timeZone)}`}
          onChange={(on) => onChange(on ? (stored.schedule ?? everyNight()) : null)}
        />
      </div>
      {schedule && (
        <>
          <SettingsRow
            description="Runs use the previous image until the new one is ready."
            htmlFor="image-schedule-time"
            label="Time"
          >
            <div className="flex flex-wrap gap-2">
              <Input
                aria-describedby="image-schedule-time-description"
                className="w-36"
                disabled={disabled}
                id="image-schedule-time"
                onChange={(event) => onChange({ ...schedule, time: event.target.value.slice(0, 5) })}
                type="time"
                value={schedule.time}
              />
              <Select
                items={items}
                onValueChange={(zone) => {
                  if (typeof zone === "string") onChange({ ...schedule, timeZone: zone });
                }}
                value={schedule.timeZone}
              >
                <SelectTrigger aria-label="Time zone" className="min-w-48 flex-1" disabled={disabled}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {items.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </SettingsRow>
          <SettingsRow label="Days">
            <div aria-label="Days" className="flex flex-wrap gap-1.5" role="group">
              {WEEK.map(({ day, name }) => {
                const on = schedule.days.includes(day);
                return (
                  <button
                    aria-label={name}
                    aria-pressed={on}
                    className={cn(
                      "h-8 rounded-md border px-2.5 text-sm outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50",
                      on ? "border-primary bg-primary/5 font-medium" : "text-muted-foreground hover:bg-muted/50"
                    )}
                    disabled={disabled}
                    key={day}
                    onClick={() =>
                      onChange({
                        ...schedule,
                        days: on ? schedule.days.filter((other) => other !== day) : [...schedule.days, day].sort(),
                      })
                    }
                    type="button"
                  >
                    {name.slice(0, 3)}
                  </button>
                );
              })}
            </div>
          </SettingsRow>
        </>
      )}
    </SettingsGroup>
  );
}

/** The same for members, who can't change it. */
export function RebuildScheduleRow({ schedule, next }: { schedule: RebuildSchedule; next: string | null }) {
  return (
    <SettingsRow label="Scheduled rebuild">
      <p className="text-sm">{describeSchedule(schedule)}</p>
      {next && <p className="text-muted-foreground text-sm">Next: {formatNext(next, schedule.timeZone)}</p>}
    </SettingsRow>
  );
}
