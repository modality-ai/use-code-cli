import type { ScheduleDraft } from "../../../web/my/schedule/schedule-model";
import { cronTime, isCronValid, normalizeCron, onceCron, timeCron } from "../../cron";

/**
 * Domain-1 schedule entries: their shape, validation, the adapter from the
 * schedule form, and pure edits on an in-memory entry list. No file access:
 * the store that persists them is ../schedule-store.ts.
 */

interface ScheduleCompletion {
  at: string;
  by: string;
}

type ScheduleDispatchState = "pending" | "sent" | "failed";

export interface ScheduleDispatch {
  state: ScheduleDispatchState;
  at: string;
  sessionId: string;
  msgId?: string;
  attempts: number;
  lastError?: string;
  /** INFO: The process that is sending this occurrence, while it is pending. */
  claimedBy?: number;
}

type ScheduleTiming =
  | { kind: "once"; cron: string; timeZone: string }
  | { kind: "routine"; cron: string; timeZone: string };

export interface ScheduleEntry {
  id: string;
  origin: "user";
  clientId: string | null;
  externalRef: null;
  project: string;
  whatToDo: string;
  notes: string | null;
  href: string;
  sessionIdOrName: string | null;
  /** Last live session id resolved by a dispatch; system-owned, null until then. */
  sessionId: string | null;
  timing: ScheduleTiming;
  enabled: boolean;
  runnable: boolean;
  startsAt: string;
  endsOn: string | null;
  createdAt: string;
  updatedAt: string;
  completions: Record<string, ScheduleCompletion>;
  dispatches: Record<string, ScheduleDispatch>;
  deletedAt: string | null;
}

export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function newEntryId(): string {
  return `sched_${crypto.randomUUID()}`;
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const DISPATCH_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function isDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_KEY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00`);
  return !Number.isNaN(parsed.getTime())
    && parsed.getFullYear() === Number(value.slice(0, 4))
    && parsed.getMonth() === Number(value.slice(5, 7)) - 1
    && parsed.getDate() === Number(value.slice(8, 10));
}

function isDispatchKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const [date, time, ...rest] = value.split("T");
  return rest.length === 0 && isDateKey(date) && typeof time === "string" && DISPATCH_TIME.test(time);
}

function isWeekdayList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((day) => Number.isInteger(day) && day >= 0 && day <= 6);
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isIsoString(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isCompletionMap(value: unknown): value is Record<string, ScheduleCompletion> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, raw]) => {
    if (!isDateKey(key)) return false;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const completion = raw as Record<string, unknown>;
    return isIsoString(completion.at) && typeof completion.by === "string";
  });
}

function isScheduleDispatchMap(value: unknown): value is Record<string, ScheduleDispatch> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, raw]) => {
    if (!isDispatchKey(key)) return false;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const dispatch = raw as Record<string, unknown>;
    if (dispatch.state !== "pending" && dispatch.state !== "sent" && dispatch.state !== "failed") return false;
    if (!isIsoString(dispatch.at)) return false;
    if (typeof dispatch.sessionId !== "string" || dispatch.sessionId.trim() === "") return false;
    if (dispatch.msgId !== undefined && (typeof dispatch.msgId !== "string" || dispatch.msgId.trim() === "")) return false;
    if (!Number.isInteger(dispatch.attempts) || (dispatch.attempts as number) < 1) return false;
    if (dispatch.lastError !== undefined && typeof dispatch.lastError !== "string") return false;
    return true;
  });
}

/** Shape check for a persisted domain-1 entry. */
export function isScheduleEntry(value: unknown): value is ScheduleEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== "string" || entry.id.trim() === "") return false;
  if (entry.origin !== "user") return false;
  if (entry.clientId !== null && typeof entry.clientId !== "string") return false;
  if (entry.externalRef !== null) return false;
  if (typeof entry.project !== "string" || entry.project.trim() === "") return false;
  if (typeof entry.whatToDo !== "string" || entry.whatToDo.trim() === "") return false;
  if (entry.notes !== null && typeof entry.notes !== "string") return false;
  if (typeof entry.href !== "string") return false;
  if (entry.sessionIdOrName !== null && typeof entry.sessionIdOrName !== "string") return false;
  if (entry.sessionId !== null
    && (typeof entry.sessionId !== "string" || entry.sessionId.trim() === "")) return false;

  const timing = entry.timing as Record<string, unknown> | undefined;
  if (!timing || typeof timing !== "object" || Array.isArray(timing)) return false;
  if (timing.kind !== "once" && timing.kind !== "routine") return false;
  if (typeof timing.timeZone !== "string" || timing.timeZone === "") return false;
  if (typeof timing.cron !== "string") return false;
  if (timing.cron.trim() !== timing.cron || normalizeCron(timing.cron) !== timing.cron) return false;
  if (!isCronValid(timing.cron)) return false;
  if (typeof entry.enabled !== "boolean" || typeof entry.runnable !== "boolean") return false;
  if (!isIsoString(entry.startsAt)) return false;
  if (entry.endsOn !== null && !isDateKey(entry.endsOn)) return false;
  if (timing.kind === "once") {
    if (typeof entry.endsOn !== "string") return false;
    if (onceCron(entry.endsOn, cronTime(timing.cron)) !== timing.cron) return false;
  }
  if (!isIsoString(entry.createdAt) || !isIsoString(entry.updatedAt)) return false;
  if (!isCompletionMap(entry.completions)) return false;
  if (!isScheduleDispatchMap(entry.dispatches)) return false;
  if (entry.deletedAt !== null && !isIsoString(entry.deletedAt)) return false;
  return true;
}

/** Shape check for the current schedule form payload. */
export function isScheduleDraft(value: unknown): value is ScheduleDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const draft = value as Record<string, unknown>;
  if (typeof draft.id !== "string" || draft.id.trim() === "") return false;
  if (typeof draft.whatToDo !== "string" || draft.whatToDo.trim() === "") return false;
  if (draft.kind !== "once" && draft.kind !== "routine") return false;
  if (typeof draft.project !== "string" || draft.project.trim() === "") return false;
  if (!isDateKey(draft.targetDate)) return false;
  if (!isOptionalBoolean(draft.enabled)) return false;

  const item = draft.item as Record<string, unknown> | undefined;
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  if (typeof item.id !== "string" || typeof item.whatToDo !== "string") return false;
  if (typeof item.sessionIdOrName !== "string") return false;
  if (typeof item.time !== "string" || typeof item.cadence !== "string") return false;
  if (typeof item.kind !== "string" || !isWeekdayList(item.days)) return false;
  if (!isOptionalBoolean(item.enabled)) return false;

  if (draft.kind !== "routine") return true;
  const routine = draft.routine as Record<string, unknown> | undefined;
  if (!routine || typeof routine !== "object" || Array.isArray(routine)) return false;
  if (typeof routine.whatToDo !== "string" || typeof routine.href !== "string") return false;
  if (typeof routine.sessionIdOrName !== "string") return false;
  if (typeof routine.time !== "string" || typeof routine.cadence !== "string") return false;
  if (!isWeekdayList(routine.days)) return false;
  return isOptionalBoolean(routine.enabled);
}

function normalizedCron(draft: ScheduleDraft): string | null {
  if (draft.kind !== "routine") return null;
  if (typeof draft.routine.cron === "string" && isCronValid(draft.routine.cron)) {
    return normalizeCron(draft.routine.cron);
  }
  return timeCron(draft.item.time, draft.routine.days);
}

/** Normalize a notes value for persistence: trim, with empty becoming null. */
export function normalizeNotes(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** Adapter from the current schedule form payload to a domain entry. */
export function entryFromDraft(draft: ScheduleDraft, timeZone = serverTimeZone()): ScheduleEntry {
  const now = new Date().toISOString();
  const date = draft.targetDate;
  const startsAt = new Date(`${date}T00:00:00`).toISOString();
  const endsOn = draft.kind === "routine" ? draft.routine.endsOn ?? null : date;
  return {
    id: newEntryId(),
    origin: "user",
    clientId: draft.id,
    externalRef: null,
    project: draft.project,
    whatToDo: draft.whatToDo,
    notes: normalizeNotes(draft.notes),
    href: draft.item.href,
    sessionIdOrName: draft.item.sessionIdOrName || null,
    sessionId: null,
    timing: draft.kind === "routine"
      ? { kind: "routine", cron: normalizedCron(draft)!, timeZone }
      : { kind: "once", cron: onceCron(date, draft.item.time), timeZone },
    enabled: draft.enabled !== false
      && draft.item.enabled !== false
      && (draft.kind !== "routine" || draft.routine.enabled !== false),
    runnable: true,
    startsAt,
    endsOn,
    createdAt: now,
    updatedAt: now,
    completions: {},
    dispatches: {},
    deletedAt: null,
  };
}

/** Domain-1 helper: the entry a client id already created, if any. */
export function findByClientId(entries: ScheduleEntry[], clientId: string | null): ScheduleEntry | undefined {
  if (!clientId) return undefined;
  return entries.find((entry) => entry.clientId === clientId && entry.deletedAt === null);
}

export type TrashMutationResult =
  | { type: "ok"; entry: ScheduleEntry }
  | { type: "not-found" }
  | { type: "conflict"; entry: ScheduleEntry };

export function listTrashedEntries(entries: ScheduleEntry[]): ScheduleEntry[] {
  return entries.filter((entry) => entry.deletedAt !== null);
}

/**
 * Clears the trash marker in a trash-store draft. Completions, timing,
 * enabled state, and clientId stay intact; only the trash marker and update
 * token change.
 */
export function restoreTrashedEntry(
  entries: ScheduleEntry[],
  id: string,
  expectedUpdatedAt: string,
): TrashMutationResult {
  const entry = entries.find((candidate) => candidate.id === id && candidate.deletedAt !== null);
  if (!entry) return { type: "not-found" };
  if (entry.updatedAt !== expectedUpdatedAt) return { type: "conflict", entry };
  entry.deletedAt = null;
  entry.updatedAt = new Date().toISOString();
  return { type: "ok", entry };
}

export function deleteTrashedEntryPermanently(
  entries: ScheduleEntry[],
  id: string,
  expectedUpdatedAt: string,
): TrashMutationResult {
  const index = entries.findIndex((candidate) => candidate.id === id && candidate.deletedAt !== null);
  if (index < 0) return { type: "not-found" };
  const entry = entries[index];
  if (!entry) return { type: "not-found" };
  if (entry.updatedAt !== expectedUpdatedAt) return { type: "conflict", entry };
  entries.splice(index, 1);
  return { type: "ok", entry };
}

export function emptyTrashedEntries(entries: ScheduleEntry[]): number {
  const before = entries.length;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry && entry.deletedAt !== null) entries.splice(index, 1);
  }
  return before - entries.length;
}
