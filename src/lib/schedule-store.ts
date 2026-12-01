import { copyFile, open, rename } from "node:fs/promises";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ScheduleSaved } from "../web/my/schedule/schedule-model";
import { isCronValid, normalizeCron, timeCron } from "./cron";
import { withLock } from "./file-lock";
import { prettyJsonFile } from "./output/json";

/**
 * Domain-1 store: user-created schedule entries and their per-occurrence
 * completions. Transcript-derived Claude loops and monitors are projections and
 * must never be written here.
 *
 * Writes are serialized (60 s stale lock), atomic (temp file + fsync + rename +
 * best-effort dir fsync), and leave a `.bak` snapshot. A malformed file is
 * quarantined and the store either recovers from `.bak` or turns read-only.
 */
export const SCHEDULE_STORE_VERSION = 1;
const LOCK_STALE_MS = 60_000;

export interface ScheduleCompletion {
  at: string;
  by: string;
}

export type ScheduleRecurrence =
  | { type: "once"; cron: null; timeZone: string }
  | { type: "routine"; cron: string; timeZone: string };

export interface ScheduleEntry {
  id: string;
  origin: "user";
  clientId: string | null;
  externalRef: null;
  project: string;
  title: string;
  notes: null;
  href: string;
  sessionId: string | null;
  sessionName: string | null;
  recurrence: ScheduleRecurrence;
  onceAt: { date: string; time: string } | null;
  enabled: boolean;
  runnable: boolean;
  startsAt: string;
  endsAt: string | null;
  endsOn: string | null;
  createdAt: string;
  updatedAt: string;
  completions: Record<string, ScheduleCompletion>;
  deletedAt: string | null;
}

export interface ScheduleStoreFile {
  version: typeof SCHEDULE_STORE_VERSION;
  generator: "use-code-cli";
  updatedAt: string;
  entries: ScheduleEntry[];
}

export interface ScheduleStoreRead {
  entries: ScheduleEntry[];
  recovery: { state: "ok" | "recovered" | "corrupt"; writesPaused: boolean };
}

export class ScheduleStoreCorruptError extends Error {
  readonly code = "SCHEDULE_STORE_CORRUPT";
  constructor() {
    super("Schedule storage is corrupt; writes are paused until it is resolved.");
    this.name = "ScheduleStoreCorruptError";
  }
}

function stateDir(): string {
  return join(process.env.HOME || homedir(), ".use-code-cli");
}

export function scheduleStorePath(): string {
  return join(stateDir(), "schedule.json");
}

function backupPath(): string {
  return `${scheduleStorePath()}.bak`;
}

function lockPath(): string {
  return join(stateDir(), "schedule.lock");
}

export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function newEntryId(): string {
  return `sched_${crypto.randomUUID()}`;
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const TIME_KEY = /^([01]\d|2[0-3]):[0-5]\d$/;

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
    if (!DATE_KEY.test(key)) return false;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const completion = raw as Record<string, unknown>;
    return isIsoString(completion.at) && typeof completion.by === "string";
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
  if (typeof entry.title !== "string" || entry.title.trim() === "") return false;
  if (entry.notes !== null) return false;
  if (typeof entry.href !== "string") return false;
  if (entry.sessionId !== null && typeof entry.sessionId !== "string") return false;
  if (entry.sessionName !== null && typeof entry.sessionName !== "string") return false;

  const recurrence = entry.recurrence as Record<string, unknown> | undefined;
  if (!recurrence || typeof recurrence !== "object") return false;
  if (recurrence.type !== "once" && recurrence.type !== "routine") return false;
  if (typeof recurrence.timeZone !== "string" || recurrence.timeZone === "") return false;
  if (recurrence.type === "routine" && typeof recurrence.cron !== "string") return false;
  if (recurrence.type === "once" && recurrence.cron !== null) return false;

  if (entry.onceAt !== null) {
    const onceAt = entry.onceAt as Record<string, unknown> | undefined;
    if (!onceAt || typeof onceAt !== "object") return false;
    if (typeof onceAt.date !== "string" || !DATE_KEY.test(onceAt.date)) return false;
    if (typeof onceAt.time !== "string" || !TIME_KEY.test(onceAt.time)) return false;
  }
  if (typeof entry.enabled !== "boolean" || typeof entry.runnable !== "boolean") return false;
  if (!isIsoString(entry.startsAt)) return false;
  if (entry.endsAt !== null && !isIsoString(entry.endsAt)) return false;
  if (entry.endsOn !== null && (typeof entry.endsOn !== "string" || !DATE_KEY.test(entry.endsOn))) return false;
  if (!isIsoString(entry.createdAt) || !isIsoString(entry.updatedAt)) return false;
  if (!isCompletionMap(entry.completions)) return false;
  if (entry.deletedAt !== null && !isIsoString(entry.deletedAt)) return false;
  return true;
}

/** Legacy localStorage/API shape (ScheduleSaved) still accepted for writes. */
export function isScheduleSaved(value: unknown): value is ScheduleSaved {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const saved = value as Record<string, unknown>;
  if (typeof saved.id !== "string" || saved.id.trim() === "") return false;
  if (typeof saved.title !== "string" || saved.title.trim() === "") return false;
  if (saved.kind !== "once" && saved.kind !== "routine") return false;
  if (typeof saved.project !== "string" || saved.project.trim() === "") return false;
  if (typeof saved.targetDate !== "string" || !DATE_KEY.test(saved.targetDate)) return false;
  if (!isOptionalBoolean(saved.enabled)) return false;

  const item = saved.item as Record<string, unknown> | undefined;
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  if (typeof item.id !== "string" || typeof item.title !== "string") return false;
  if (typeof item.time !== "string" || typeof item.cadence !== "string") return false;
  if (typeof item.kind !== "string" || !isWeekdayList(item.days)) return false;
  if (!isOptionalBoolean(item.enabled)) return false;

  if (saved.kind !== "routine") return true;
  const routine = saved.routine as Record<string, unknown> | undefined;
  if (!routine || typeof routine !== "object" || Array.isArray(routine)) return false;
  if (typeof routine.title !== "string" || typeof routine.href !== "string") return false;
  if (typeof routine.time !== "string" || typeof routine.cadence !== "string") return false;
  if (!isWeekdayList(routine.days)) return false;
  return isOptionalBoolean(routine.enabled);
}

function normalizedCron(add: ScheduleSaved): string | null {
  if (add.kind !== "routine") return null;
  if (typeof add.routine.cron === "string" && isCronValid(add.routine.cron)) {
    return normalizeCron(add.routine.cron);
  }
  return timeCron(add.item.time, add.routine.days);
}

/** Adapter from the legacy form payload to the domain-1 entry schema. */
export function entryFromLegacyAdd(add: ScheduleSaved, timeZone = serverTimeZone()): ScheduleEntry {
  const now = new Date().toISOString();
  const date = add.targetDate;
  const startsAt = new Date(`${date}T00:00:00`).toISOString();
  const endsOn = add.kind === "routine" ? add.routine.endsOn ?? null : date;
  return {
    id: newEntryId(),
    origin: "user",
    clientId: add.id,
    externalRef: null,
    project: add.project,
    title: add.title,
    notes: null,
    href: add.item.href,
    sessionId: add.item.sessionId || null,
    sessionName: add.item.sessionName || null,
    recurrence: add.kind === "routine"
      ? { type: "routine", cron: normalizedCron(add)!, timeZone }
      : { type: "once", cron: null, timeZone },
    onceAt: add.kind === "once" ? { date, time: add.item.time } : null,
    enabled: add.enabled !== false
      && add.item.enabled !== false
      && (add.kind !== "routine" || add.routine.enabled !== false),
    runnable: true,
    startsAt,
    endsAt: endsOn ? new Date(`${endsOn}T23:59:59.999`).toISOString() : null,
    endsOn,
    createdAt: now,
    updatedAt: now,
    completions: {},
    deletedAt: null,
  };
}

function emptyRead(recovery: ScheduleStoreRead["recovery"]): ScheduleStoreRead {
  return { entries: [], recovery };
}

function parseStore(raw: string): ScheduleEntry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.entries)) {
    return record.entries.filter(isScheduleEntry);
  }
  // Migration path from the earlier `{ adds: ScheduleSaved[] }` shape.
  if (Array.isArray(record.adds)) {
    return record.adds.filter(isScheduleSaved).map((add) => entryFromLegacyAdd(add));
  }
  return undefined;
}

function quarantine(path: string): void {
  try {
    renameSync(path, join(stateDir(), `schedule.corrupt.${Date.now()}.json`));
  } catch {
    // Best effort; the caller still degrades to a read-only or recovered store.
  }
}

function readFromDisk(): ScheduleStoreRead {
  const path = scheduleStorePath();
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return emptyRead({ state: "ok", writesPaused: false });
  }

  const entries = parseStore(raw);
  if (entries) return { entries, recovery: { state: "ok", writesPaused: false } };

  // Recover from the last good snapshot. The corrupt file is quarantined only
  // once a backup can replace it; with no backup it stays in place so writes
  // remain paused instead of silently starting from an empty store.
  try {
    const backup = parseStore(readFileSync(backupPath(), "utf8"));
    if (backup) {
      quarantine(path);
      return { entries: backup, recovery: { state: "recovered", writesPaused: false } };
    }
  } catch {
    // No usable backup either.
  }
  return emptyRead({ state: "corrupt", writesPaused: true });
}

export function readScheduleStore(): ScheduleStoreRead {
  return readFromDisk();
}

function cloneEntries(entries: ScheduleEntry[]): ScheduleEntry[] {
  return JSON.parse(JSON.stringify(entries)) as ScheduleEntry[];
}

async function fsyncDirectory(dir: string): Promise<void> {
  // Directory fsync is best-effort: macOS rejects it on some filesystems.
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeStore(entries: ScheduleEntry[]): Promise<void> {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = scheduleStorePath();
  const tmp = `${path}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const file: ScheduleStoreFile = {
    version: SCHEDULE_STORE_VERSION,
    generator: "use-code-cli",
    updatedAt: new Date().toISOString(),
    entries,
  };

  const handle = await open(tmp, "w", 0o600);
  try {
    await handle.writeFile(prettyJsonFile(file));
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    await copyFile(path, backupPath());
  } catch {
    // First write, or the previous file vanished: no backup to keep.
  }
  await rename(tmp, path);
  try {
    await fsyncDirectory(dir);
  } catch {
    // Metadata durability is best effort.
  }
}

/**
 * Locked read-modify-write. The callback mutates the draft in place; the store
 * persists it atomically. Throws ScheduleStoreCorruptError when writes are
 * paused because neither the file nor `.bak` could be recovered.
 */
export async function mutateScheduleStore<T>(fn: (entries: ScheduleEntry[]) => T): Promise<T> {
  return withLock(lockPath(), async () => {
    const { entries, recovery } = readFromDisk();
    if (recovery.writesPaused) throw new ScheduleStoreCorruptError();
    const draft = cloneEntries(entries);
    const result = fn(draft);
    await writeStore(draft);
    return result;
  }, { staleMs: LOCK_STALE_MS });
}

/** Domain-1 helper: the entry a legacy client id already created, if any. */
export function findByClientId(entries: ScheduleEntry[], clientId: string | null): ScheduleEntry | undefined {
  if (!clientId) return undefined;
  return entries.find((entry) => entry.clientId === clientId && entry.deletedAt === null);
}
