import { cronMatchesDate, cronWeekdays, nextCronTime } from "./cron";
import type { ScheduleEntry } from "./stores/helper/schedule-entry";
import { dateKey, weekdayLong } from "./schedule-date";

/**
 * Domain 1 read model: schedule entries owned by use-code-cli.
 *
 * Transcript-derived Claude loops and monitors are a separate read model
 * (`schedule-projections.ts`) and must never be merged into this data.
 */
export type ScheduleKind = "routine" | "once";

export interface ScheduleItem {
  id: string;
  sessionIdOrName: string;
  whatToDo: string;
  time: string;
  /** The rule the time was derived from, for the card's title. */
  cron?: string;
  kind: ScheduleKind;
  cadence: string;
  days: number[];
  completed: boolean;
  href: string;
  enabled?: boolean;
  clientId?: string | null;
  updatedAt?: string;
}

export interface ScheduleRoutine {
  id: string;
  sessionIdOrName: string;
  whatToDo: string;
  time: string;
  /** The rule the time was derived from, for the card's title. */
  cron?: string;
  cadence: string;
  days: number[];
  href: string;
  enabled?: boolean;
  clientId?: string | null;
  updatedAt?: string;
}

export interface ScheduleData {
  date: string;
  countToday: number;
  items: ScheduleItem[];
  routines: ScheduleRoutine[];
}

export function cadenceForDays(days: number[], recurring: boolean): string {
  if (!recurring) return "Today only";
  if (days.length === 7) return "Daily";
  if (days.length === 1) {
    const name = weekdayLong(days[0] ?? 0);
    return name === "Wednesday" ? "Wednesdays" : name === "Saturday" ? "Saturdays" : `${name}s`;
  }
  if (days.length === 0) return "Daily";
  return days.map((day) => weekdayLong(day).slice(0, 3)).join(", ");
}

function sessionRefFor(entry: ScheduleEntry): string {
  return entry.sessionIdOrName || entry.project;
}

function routineFields(entry: ScheduleEntry): { time: string; cron: string; days: number[]; cadence: string } {
  if (entry.timing.kind !== "routine") return { time: "00:00", cron: "", days: [], cadence: "Today only" };
  const days = cronWeekdays(entry.timing.cron);
  return {
    time: nextCronTime(entry.timing.cron),
    cron: entry.timing.cron,
    days,
    cadence: cadenceForDays(days, true),
  };
}

/** Build the schedule payload for one date from domain-1 entries only. */
export function buildScheduleData(entries: ScheduleEntry[], date: Date): ScheduleData {
  const key = dateKey(date);
  const items: ScheduleItem[] = [];
  const routines: ScheduleRoutine[] = [];

  for (const entry of entries) {
    if (entry.deletedAt !== null) continue;
    const ref = sessionRefFor(entry);
    const completed = entry.completions[key] !== undefined;

    if (entry.timing.kind === "routine") {
      const fields = routineFields(entry);
      routines.push({
        id: entry.id,
        sessionIdOrName: ref,
        whatToDo: entry.whatToDo,
        time: fields.time,
        cron: fields.cron,
        cadence: fields.cadence,
        days: fields.days,
        href: entry.href,
        enabled: entry.enabled,
        clientId: entry.clientId,
        updatedAt: entry.updatedAt,
      });
      // Plan §4.4: a routine appears on its active days, or when completed.
      if (!completed && !cronMatchesDate(entry.timing.cron, date)) continue;
      items.push({
        id: entry.id,
        sessionIdOrName: ref,
        whatToDo: entry.whatToDo,
        time: fields.time,
        cron: fields.cron,
        kind: "routine",
        cadence: fields.cadence,
        days: fields.days,
        completed,
        href: entry.href,
        enabled: entry.enabled,
        clientId: entry.clientId,
        updatedAt: entry.updatedAt,
      });
      continue;
    }

    // A once entry is stored as a month/day cron, which repeats every year;
    // only its exact endsOn date is an occurrence.
    if (entry.endsOn !== key) continue;
    items.push({
      id: entry.id,
      sessionIdOrName: ref,
      whatToDo: entry.whatToDo,
      time: nextCronTime(entry.timing.cron),
      cron: entry.timing.cron,
      kind: "once",
      cadence: "Today only",
      days: [date.getDay()],
      completed,
      href: entry.href,
      enabled: entry.enabled,
      clientId: entry.clientId,
      updatedAt: entry.updatedAt,
    });
  }

  items.sort((a, b) => a.time.localeCompare(b.time) || a.whatToDo.localeCompare(b.whatToDo));
  routines.sort((a, b) => a.time.localeCompare(b.time) || a.whatToDo.localeCompare(b.whatToDo));

  return {
    date: key,
    countToday: items.filter((item) => item.enabled !== false).length,
    items,
    routines,
  };
}
