import type {
  ScheduleData as BaseScheduleData,
  ScheduleItem as BaseScheduleItem,
  ScheduleRoutine as BaseScheduleRoutine,
} from "../../../lib/schedule";

export type CreateKind = "once" | "routine";

export interface ScheduleItem extends BaseScheduleItem {
  ends?: string;
  endsOn?: string;
  cron?: string;
  project?: string;
  enabled?: boolean;
}

export interface ScheduleRoutine extends BaseScheduleRoutine {
  ends?: string;
  endsOn?: string;
  cron?: string;
  project?: string;
  enabled?: boolean;
}

export interface ScheduleData extends BaseScheduleData {
  items: ScheduleItem[];
  routines: ScheduleRoutine[];
}

export type ScheduleDraft =
  | {
      id: string;
      whatToDo: string;
      kind: "once";
      project: string;
      item: ScheduleItem;
      targetDate: string;
      enabled?: boolean;
      notes?: string | null;
    }
  | {
      id: string;
      whatToDo: string;
      kind: "routine";
      project: string;
      item: ScheduleItem;
      routine: ScheduleRoutine;
      targetDate: string;
      enabled?: boolean;
      notes?: string | null;
    };

export const eyebrow = "text-[10px] font-medium uppercase leading-[14px] tracking-[0.16em] text-text-muted";

/** Render an optional scalar for a definition list, falling back to a dash. */
export function dash(value: unknown): string {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number") return String(value);
  return "-";
}

/** Localized timestamp for trashed-item display; unparseable values pass through. */
export function formatDeletedAt(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function emptySchedule(dateKey: string): ScheduleData {
  return { date: dateKey, countToday: 0, items: [], routines: [] };
}

const NOTICE_KEY = "schedule:notice";

export function setScheduleNotice(message: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(NOTICE_KEY, message);
  } catch {
    // Ignore private-mode / quota failures.
  }
}

export function takeScheduleNotice(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const message = window.sessionStorage.getItem(NOTICE_KEY);
    if (message) window.sessionStorage.removeItem(NOTICE_KEY);
    return message;
  } catch {
    return null;
  }
}
