const WEEKDAY_NAMES: Record<string, number> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface CronFields {
  minute: string;
  hour: string;
  day: string;
  month: string;
  weekday: string;
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** Accept 5-field crons and 6-field crons with leading seconds. */
export function splitCron(rule: string): CronFields {
  const fields = rule.trim().split(/\s+/).filter(Boolean);
  const [minute, hour, day, month, weekday] = fields.length >= 6 ? fields.slice(-5) : fields;
  return {
    minute: minute ?? "*",
    hour: hour ?? "*",
    day: day ?? "*",
    month: month ?? "*",
    weekday: weekday ?? "*",
  };
}

export function normalizeCron(rule: string): string {
  const fields = splitCron(rule);
  return `${fields.minute} ${fields.hour} ${fields.day} ${fields.month} ${fields.weekday}`;
}

export function cronWeekdays(rule: string): number[] {
  return parseField(splitCron(rule).weekday, 0, 6, WEEKDAY_NAMES);
}

/**
 * The rule's clock time as HH:MM, or "--:--" when it has more than one time
 * (a list, a range or a step in hour/minute). Display only: prefer
 * nextCronTime for anything the user reads, this one is for sorting and for
 * code that wants the literal time of a simple rule.
 */
export function cronTime(rule: string): string {
  const fields = splitCron(rule);
  if (!/^\d+$/.test(fields.hour) || !/^\d+$/.test(fields.minute)) return "--:--";
  return `${pad(Number(fields.hour))}:${pad(Number(fields.minute))}`;
}

/**
 * The rule's earliest time of day as HH:MM ("0 9,18 * * *" -> "09:00"), or
 * NO_NEXT_RUN for an invalid rule. Unlike nextCronTime it ignores the clock,
 * so it is a stable sort key: cronTime's semantics extended to lists, ranges
 * and steps.
 */
export function cronFirstTime(rule: string): string {
  if (!isCronValid(rule)) return NO_NEXT_RUN;
  const { hours, minutes } = allFields(rule);
  return `${pad(Math.min(...hours))}:${pad(Math.min(...minutes))}`;
}

/**
 * Display fallback when a rule has no next run: invalid, or nothing inside
 * nextCronRuns' two-year search window (e.g. 29 February on a non-leap window).
 */
export const NO_NEXT_RUN = "--:--";

/**
 * The next occurrence's clock time as HH:MM - the time to show for any rule,
 * including ones with several times ("0 9,18 * * *" -> "18:00" after 9am),
 * where cronTime can only say "--:--". Falls back to NO_NEXT_RUN when there is
 * no next run; callers should show the rule itself alongside it (title or
 * cadence line) so the fallback stays understandable.
 */
export function nextCronTime(rule: string, now: Date = new Date()): string {
  const next = nextCronRuns(rule, now, 1)[0];
  return next ? `${pad(next.getHours())}:${pad(next.getMinutes())}` : NO_NEXT_RUN;
}

function resolveToken(token: string, names?: Record<string, number>): number | undefined {
  if (names) {
    const named = names[token.toLowerCase()];
    if (named !== undefined) return named;
  }
  const value = Number(token);
  return Number.isFinite(value) ? value : undefined;
}

function expandPart(part: string, min: number, max: number, names?: Record<string, number>): number[] {
  const [rangeToken, stepToken] = part.split("/");
  const step = stepToken === undefined ? 1 : Math.max(1, Number(stepToken) || 1);
  const [startToken, endToken] = (rangeToken ?? "").split("-");
  let start: number | undefined;
  let end: number | undefined;

  if (startToken === "*") {
    start = min;
    end = max;
  } else if (startToken) {
    start = resolveToken(startToken, names);
    end = endToken ? resolveToken(endToken, names) : start;
  }
  if (start === undefined) return [];
  if (end === undefined) end = start;

  if (names && end < start) {
    const wrapped: number[] = [];
    for (let value = start; value <= max; value += step) wrapped.push(value);
    for (let value = min; value <= end; value += step) wrapped.push(value);
    return wrapped;
  }
  if (end < start) return [];

  const values: number[] = [];
  for (let value = start; value <= end; value += step) values.push(value);
  return values;
}

function parseField(field: string, min: number, max: number, names?: Record<string, number>): number[] {
  if (!field || field === "*" || field === "?") return Array.from({ length: max - min + 1 }, (_, index) => min + index);
  const seen = new Set<number>();
  for (const part of field.split(",")) {
    if (!part) continue;
    for (const value of expandPart(part, min, max, names)) {
      const normalized = names && value === 7 && max === 6 ? 0 : value;
      if (normalized >= min && normalized <= max) seen.add(normalized);
    }
  }
  return [...seen].sort((a, b) => a - b);
}

function allFields(rule: string) {
  const fields = splitCron(rule);
  return {
    fields,
    minutes: parseField(fields.minute, 0, 59),
    hours: parseField(fields.hour, 0, 23),
    days: parseField(fields.day, 1, 31),
    months: parseField(fields.month, 1, 12, MONTH_NAMES),
    weekdays: parseField(fields.weekday, 0, 6, WEEKDAY_NAMES),
  };
}

export function isCronValid(rule: string): boolean {
  if (rule.trim().split(/\s+/).filter(Boolean).length < 5) return false;
  const parsed = allFields(rule);
  return Object.values(parsed).every((value) => !Array.isArray(value) || value.length > 0);
}

type DayParts = Pick<Date, "getDate" | "getDay">;

function dayMatches(date: DayParts, days: number[], weekdays: number[], dayField: string, weekdayField: string): boolean {
  const dayRestricted = dayField !== "*" && dayField !== "?";
  const weekdayRestricted = weekdayField !== "*" && weekdayField !== "?";
  const dayOk = days.includes(date.getDate());
  const weekdayOk = weekdays.includes(date.getDay());
  if (dayRestricted && weekdayRestricted) return dayOk || weekdayOk;
  return dayOk && weekdayOk;
}

export function scheduleLocalParts(now: Date, timeZone: string): {
  dateKey: string;
  time: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(now)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const weekday = WEEKDAY_NAMES[(parts.weekday ?? "").toLowerCase()] ?? 0;
  return {
    dateKey: `${year}-${pad(month)}-${pad(day)}`,
    time: `${pad(hour)}:${pad(minute)}`,
    year,
    month,
    day,
    hour,
    minute,
    weekday,
  };
}

export function cronMatchesMinute(rule: string, now: Date, timeZone: string): boolean {
  if (!isCronValid(rule)) return false;
  try {
    const { fields, minutes, hours, days, months, weekdays } = allFields(rule);
    const local = scheduleLocalParts(now, timeZone);
    const localDay = { getDate: () => local.day, getDay: () => local.weekday };
    return (
      minutes.includes(local.minute) &&
      hours.includes(local.hour) &&
      months.includes(local.month) &&
      dayMatches(localDay, days, weekdays, fields.day, fields.weekday)
    );
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

export function cronMatchesDate(rule: string, date: Date): boolean {
  const { fields, days, months, weekdays } = allFields(rule);
  return (
    months.includes(date.getMonth() + 1) &&
    dayMatches(date, days, weekdays, fields.day, fields.weekday)
  );
}

function describeWeekday(field: string): string {
  if (field === "*" || field === "?" || !field) return "every day";
  const values = parseField(field, 0, 6, WEEKDAY_NAMES);
  if (values.length === 0) return field;
  if (values.length === 7) return "every day";
  const names = values.map((value) => WEEKDAYS[value] ?? String(value));
  if (/^\d+-\d+(?:\/\d+)?$/.test(field) || /^[a-z]+-[a-z]+$/i.test(field)) {
    const first = names[0] ?? "";
    const last = names[names.length - 1] ?? "";
    return `${first} to ${last}`;
  }
  if (names.length === 1) return names[0] ?? "";
  return names.map((name) => name.slice(0, 3)).join(", ");
}

export function cronSummary(rule: string): string {
  const { fields, minutes, hours } = allFields(rule);
  let time = "At the scheduled time";
  if (/^\d+$/.test(fields.minute) && /^\d+$/.test(fields.hour)) {
    const hour = hours[0];
    const minute = minutes[0];
    if (hour !== undefined && minute !== undefined) time = `At ${pad(hour)}:${pad(minute)}`;
  } else if (fields.minute.startsWith("*/")) {
    time = `Every ${fields.minute.slice(2)} minutes`;
  } else if (fields.hour.startsWith("*/")) {
    time = `Every ${fields.hour.slice(2)} hours`;
  }
  return `${time}, ${describeWeekday(fields.weekday)}`;
}

/** Next local-time occurrences of a cron rule. */
export function nextCronRuns(rule: string, now: Date, count = 3, until?: Date): Date[] {
  if (!isCronValid(rule)) return [];
  const { fields, minutes, hours, days, months, weekdays } = allFields(rule);
  const start = new Date(now);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);

  const results: Date[] = [];
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const limit = until ? new Date(until) : new Date(start);
  if (!until) limit.setFullYear(limit.getFullYear() + 2);

  for (; cursor <= limit && results.length < count; cursor.setDate(cursor.getDate() + 1)) {
    if (!months.includes(cursor.getMonth() + 1)) continue;
    if (!dayMatches(cursor, days, weekdays, fields.day, fields.weekday)) continue;

    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), hour, minute, 0, 0);
        if (candidate < start) continue;
        if (until && candidate > until) return results;
        results.push(candidate);
        if (results.length === count) return results;
      }
    }
  }
  return results;
}

/** Build a date-specific 5-field cron from a YYYY-MM-DD date and HH:MM time. */
export function onceCron(date: string, time: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const month = match ? Number(match[2]) : 1;
  const day = match ? Number(match[3]) : 1;
  const [minute, hour] = timeCron(time).split(" ");
  return normalizeCron(`${minute ?? "0"} ${hour ?? "0"} ${day} ${month} *`);
}

/** Build a 5-field cron from a HH:MM time and optional weekday numbers (0=Sunday). */
export function timeCron(time: string, weekdays?: number[]): string {
  const [hourToken, minuteToken] = time.split(":");
  const hour = Number(hourToken);
  const minute = Number(minuteToken);
  const hourField = Number.isFinite(hour) ? String(hour) : "*";
  const minuteField = Number.isFinite(minute) ? String(minute) : "0";
  let weekdayField = "*";
  if (weekdays) {
    const days = [...new Set(weekdays)].sort((a, b) => a - b);
    if (days.length > 0 && days.length < 7) weekdayField = days.join(",");
  }
  return `${minuteField} ${hourField} * * ${weekdayField}`;
}

export type ScheduleCronMode = "daily" | "weekly" | "cron";

export interface ScheduleCronInput {
  mode: ScheduleCronMode;
  time: string;
  weekdays?: number[];
  cronRule?: string;
}

/** Translate the schedule form's repeat mode into a 5-field cron. */
export function scheduleCron({ mode, time, weekdays, cronRule }: ScheduleCronInput): string {
  if (mode === "cron") return normalizeCron(cronRule ?? "");
  return timeCron(time, mode === "weekly" ? weekdays : undefined);
}
