/**
 * Parse a time bound for list filters like `--since` / `--until`.
 *
 * Accepted forms (local time, epoch milliseconds returned):
 * - a relative age: `30m`, `2h`, `7d` (also `s`, `w`) or `90` (minutes)
 * - a date: `2026-12-20` (the start of the day, or its very end when
 *   `bareDateEnd` is set, for an upper `--until` bound)
 * - a date and time: `2026-12-20 08:15`, `2026-12-20T08:15:12` (exact)
 * - a clock time today: `08:15`, moved to the neighbouring day when needed so
 *   a `past` bound is never ahead of now and a `future` bound never behind it
 *   (`--since 23:00` at 00:20 means "yesterday evening")
 *
 * Returns undefined when the input is not one of these forms, and the caller
 * reports it as an invalid flag value.
 */
export function parseTimeBound(
  value: string,
  opts: { now?: number; direction?: "past" | "future"; bareDateEnd?: boolean } = {},
): number | undefined {
  const now = opts.now ?? Date.now();
  const v = value.trim().toLowerCase();
  if (v === "") return undefined;

  // Relative age: 30m, 2h, 7d, 1w, or a bare number of minutes.
  const rel = /^(\d+)\s*([smhdw])?$/.exec(v);
  if (rel) {
    const n = Number(rel[1]);
    const unitMs: Record<string, number> = {
      s: 1_000,
      m: 60_000,
      h: 3_600_000,
      d: 86_400_000,
      w: 604_800_000,
    };
    return now - n * unitMs[rel[2] ?? "m"]!;
  }

  // Clock time only: today, or the neighbouring day when that makes a
  // --since bound past and a --until bound future.
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(v);
  if (clock) {
    const [h, min, sec] = [Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0)];
    if (h > 23 || min > 59 || sec > 59) return undefined;
    const d = new Date(now);
    d.setHours(h, min, sec, 0);
    if (opts.direction === "past" && d.getTime() > now) d.setDate(d.getDate() - 1);
    if (opts.direction === "future" && d.getTime() < now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }

  // Date, optionally with a time. `new Date` reads "2026-12-20" as UTC
  // midnight, so build local dates field by field instead.
  const date = /^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (date) {
    const [y, mo, day, h, min, sec] = date.slice(1).map((p) => Number(p ?? 0));
    if (h! > 23 || min! > 59 || sec! > 59) return undefined;
    const d = new Date(y!, mo! - 1, day!, h, min, sec);
    // Reject date fields that rolled over (month 13, Feb 30).
    if (d.getFullYear() !== y || d.getMonth() !== mo! - 1 || d.getDate() !== day) return undefined;
    // A bare date as an upper bound means the whole day, so "until D"
    // includes D and "since D until D" covers exactly that day. An explicit
    // time keeps its exact meaning.
    if (opts.bareDateEnd && date[4] === undefined) d.setHours(23, 59, 59, 999);
    return d.getTime();
  }

  return undefined;
}

/** Render a parsed bound back for messages as a local `YYYY-MM-DD HH:MM:SS`. */
export function describeTimeBound(ms: number): string {
  return new Date(ms).toLocaleString("sv-SE").slice(0, 19);
}
