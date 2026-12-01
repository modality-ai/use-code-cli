import { copyFile, open, rename } from "node:fs/promises";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ScheduleSaved } from "../web/my/schedule/schedule-model";
import { cronTime, isCronValid, normalizeCron, onceCron, timeCron } from "./cron";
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

export type ScheduleTiming =
  | { kind: "once"; cron: string; timeZone: string }
  | { kind: "routine"; cron: string; timeZone: string };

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
  timing: ScheduleTiming;
  enabled: boolean;
  runnable: boolean;
  startsAt: string;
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

function isDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_KEY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00`);
  return !Number.isNaN(parsed.getTime())
    && parsed.getFullYear() === Number(value.slice(0, 4))
    && parsed.getMonth() === Number(value.slice(5, 7)) - 1
    && parsed.getDate() === Number(value.slice(8, 10));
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
  if (!isDateKey(saved.targetDate)) return false;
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
    timing: add.kind === "routine"
      ? { kind: "routine", cron: normalizedCron(add)!, timeZone }
      : { kind: "once", cron: onceCron(date, add.item.time), timeZone },
    enabled: add.enabled !== false
      && add.item.enabled !== false
      && (add.kind !== "routine" || add.routine.enabled !== false),
    runnable: true,
    startsAt,
    endsOn,
    createdAt: now,
    updatedAt: now,
    completions: {},
    deletedAt: null,
  };
}

type Recovery = ScheduleStoreRead["recovery"];
type StoreKind = "active" | "trash";

interface SplitSnapshot {
  active: ScheduleEntry[];
  trash: ScheduleEntry[];
  activeRecovery: Recovery;
  trashRecovery: Recovery;
}

function emptyRead(recovery: Recovery): ScheduleStoreRead {
  return { entries: [], recovery };
}

/**
 * Rewrites the pre-`timing` persisted shape (`recurrence` + `onceAt`) into the
 * current schema. Without this, an upgrade filters every old entry out of the
 * array and the next write persists the empty result.
 */
function upgradePersistedEntry(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const entry = value as Record<string, unknown>;
  if (entry.timing !== undefined) return value;
  const recurrence = entry.recurrence as Record<string, unknown> | undefined;
  if (!recurrence || typeof recurrence !== "object" || Array.isArray(recurrence)) return value;
  const timeZone = typeof recurrence.timeZone === "string" && recurrence.timeZone
    ? recurrence.timeZone
    : serverTimeZone();

  if (recurrence.type === "routine" && typeof recurrence.cron === "string") {
    entry.timing = { kind: "routine", cron: normalizeCron(recurrence.cron), timeZone };
  } else if (recurrence.type === "once") {
    const onceAt = entry.onceAt as Record<string, unknown> | undefined;
    const date = typeof onceAt?.date === "string" ? onceAt.date : entry.endsOn;
    const time = typeof onceAt?.time === "string" ? onceAt.time : undefined;
    if (typeof date === "string" && time) {
      entry.timing = { kind: "once", cron: onceCron(date, time), timeZone };
    }
  }
  delete entry.recurrence;
  delete entry.onceAt;
  delete entry.endsAt;
  return entry;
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
    return record.entries.map(upgradePersistedEntry).filter(isScheduleEntry);
  }
  // Migration path from the earlier `{ adds: ScheduleSaved[] }` envelope.
  if (Array.isArray(record.adds)) {
    return record.adds.filter(isScheduleSaved).map((add) => entryFromLegacyAdd(add));
  }
  return undefined;
}

export function scheduleTrashStorePath(): string {
  return join(stateDir(), "schedule-trash.json");
}

function storePath(kind: StoreKind): string {
  return kind === "active" ? scheduleStorePath() : scheduleTrashStorePath();
}

function storeBackupPath(kind: StoreKind): string {
  return `${storePath(kind)}.bak`;
}

function quarantine(kind: StoreKind, path: string): void {
  const prefix = kind === "active" ? "schedule.corrupt." : "schedule-trash.corrupt.";
  try {
    renameSync(path, join(stateDir(), `${prefix}${Date.now()}.${crypto.randomUUID()}.json`));
  } catch {
    // Best effort; the caller still degrades to a read-only or recovered store.
  }
}

function readStore(kind: StoreKind): ScheduleStoreRead {
  const path = storePath(kind);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return emptyRead({ state: "ok", writesPaused: false });
  }

  const entries = parseStore(raw);
  if (entries) return { entries, recovery: { state: "ok", writesPaused: false } };

  // Each file recovers from its own snapshot. A corrupt file is quarantined
  // only once a backup can replace it; otherwise writes stay paused.
  try {
    const backup = parseStore(readFileSync(storeBackupPath(kind), "utf8"));
    if (backup) {
      quarantine(kind, path);
      return { entries: backup, recovery: { state: "recovered", writesPaused: false } };
    }
  } catch {
    // No usable backup either.
  }
  return emptyRead({ state: "corrupt", writesPaused: true });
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

async function writeStore(kind: StoreKind, entries: ScheduleEntry[]): Promise<void> {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = storePath(kind);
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
    await copyFile(path, storeBackupPath(kind));
  } catch {
    // First write, or a missing previous file: no backup to keep.
  }
  await rename(tmp, path);
  try {
    await fsyncDirectory(dir);
  } catch {
    // Metadata durability is best effort.
  }
}

async function writeStores(
  order: StoreKind[],
  data: { active?: ScheduleEntry[]; trash?: ScheduleEntry[] },
): Promise<void> {
  for (const kind of order) {
    const entries = kind === "active" ? data.active : data.trash;
    if (entries) await writeStore(kind, entries);
  }
}

function recoveryRank(state: Recovery["state"]): number {
  if (state === "corrupt") return 2;
  if (state === "recovered") return 1;
  return 0;
}

function combineRecovery(recoveries: Recovery[]): Recovery {
  const state = recoveries.reduce<Recovery["state"]>((worst, recovery) =>
    recoveryRank(recovery.state) > recoveryRank(worst) ? recovery.state : worst, "ok");
  return { state, writesPaused: recoveries.some((recovery) => recovery.writesPaused) };
}

/** Remove cross-store duplicates in memory; newer updatedAt wins, trash wins ties. */
function reconcileDuplicates(activeIn: ScheduleEntry[], trashIn: ScheduleEntry[]) {
  let active = activeIn;
  let trash = trashIn;
  let changed = false;
  const trashById = new Map(trash.map((entry) => [entry.id, entry]));
  for (const [id, trashed] of trashById) {
    const activeEntry = active.find((entry) => entry.id === id);
    if (!activeEntry) continue;
    const preferTrash = Date.parse(trashed.updatedAt) >= Date.parse(activeEntry.updatedAt);
    if (preferTrash) {
      active = active.filter((entry) => entry.id !== id);
    } else {
      trash = trash.filter((entry) => entry.id !== id);
    }
    changed = true;
  }
  return { active, trash, changed };
}

/**
 * Prepare both stores under the shared lock: reconcile crash duplicates and
 * migrate legacy trashed entries out of the active file. Migration is skipped
 * when the trash store is unhealthy; active-only work then remains available.
 */
async function prepareSplitUnlocked(): Promise<SplitSnapshot> {
  const activeRead = readStore("active");
  const trashRead = readStore("trash");
  let active = cloneEntries(activeRead.entries);
  let trash = cloneEntries(trashRead.entries);
  let changed = false;

  if (!activeRead.recovery.writesPaused && !trashRead.recovery.writesPaused) {
    const reconciled = reconcileDuplicates(active, trash);
    active = reconciled.active;
    trash = reconciled.trash;
    changed = changed || reconciled.changed;

    const legacy = active.filter((entry) => entry.deletedAt !== null);
    if (legacy.length > 0) {
      const legacyIds = new Set(legacy.map((entry) => entry.id));
      for (const entry of legacy) {
        const index = trash.findIndex((candidate) => candidate.id === entry.id);
        if (index < 0) {
          trash.push(entry);
        } else {
          const existing = trash[index]!;
          if (Date.parse(entry.updatedAt) > Date.parse(existing.updatedAt)) trash[index] = entry;
        }
      }
      active = active.filter((entry) => !legacyIds.has(entry.id));
      changed = true;
    }
  }

  // Destination first: migrated/duplicated entries land in trash before the
  // active copy is removed.
  if (changed) await writeStores(["trash", "active"], { trash, active });

  return {
    active,
    trash,
    activeRecovery: activeRead.recovery,
    trashRecovery: trashRead.recovery,
  };
}

function withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  return withLock(lockPath(), fn, { staleMs: LOCK_STALE_MS });
}

function requireWritable(scope: "active" | "trash" | "both", snapshot: SplitSnapshot): void {
  const paused = scope === "active"
    ? snapshot.activeRecovery.writesPaused
    : scope === "trash"
      ? snapshot.trashRecovery.writesPaused
      : snapshot.activeRecovery.writesPaused || snapshot.trashRecovery.writesPaused;
  if (paused) throw new ScheduleStoreCorruptError();
}

/** Active-only read. Trash corruption is neither required nor reported. */
export async function readActiveScheduleStore(): Promise<ScheduleStoreRead> {
  const snapshot = await withStoreLock(() => prepareSplitUnlocked());
  return {
    entries: snapshot.active.filter((entry) => entry.deletedAt === null),
    recovery: snapshot.activeRecovery,
  };
}

/** Trash-only read. Active corruption is neither required nor reported. */
export async function readTrashScheduleStore(): Promise<ScheduleStoreRead> {
  const snapshot = await withStoreLock(() => prepareSplitUnlocked());
  return {
    entries: snapshot.trash.filter((entry) => entry.deletedAt !== null),
    recovery: snapshot.trashRecovery,
  };
}

/** Compatibility view: active + trash entries with combined recovery. */
export function readScheduleStore(): ScheduleStoreRead {
  const activeRead = readStore("active");
  const trashRead = readStore("trash");
  const reconciled = reconcileDuplicates(activeRead.entries, trashRead.entries);
  return {
    entries: [...reconciled.active, ...reconciled.trash],
    recovery: combineRecovery([activeRead.recovery, trashRead.recovery]),
  };
}

/** Active-only mutation; preserves legacy trash entries if migration is blocked. */
export async function mutateActiveScheduleStore<T>(fn: (entries: ScheduleEntry[]) => T): Promise<T> {
  return withStoreLock(async () => {
    const snapshot = await prepareSplitUnlocked();
    requireWritable("active", snapshot);
    const active = snapshot.active.filter((entry) => entry.deletedAt === null);
    const preserved = snapshot.active.filter((entry) => entry.deletedAt !== null);
    const result = fn(active);
    await writeStores(["active"], { active: [...active, ...preserved] });
    return result;
  });
}

/** Trash-only mutation; active-store health is irrelevant. */
export async function mutateTrashScheduleStore<T>(fn: (entries: ScheduleEntry[]) => T): Promise<T> {
  return withStoreLock(async () => {
    const snapshot = await prepareSplitUnlocked();
    requireWritable("trash", snapshot);
    const trash = snapshot.trash.filter((entry) => entry.deletedAt !== null);
    const result = fn(trash);
    await writeStores(["trash"], { trash });
    return result;
  });
}

/** Compatibility mutation over a combined draft; requires both stores healthy. */
export async function mutateScheduleStore<T>(fn: (entries: ScheduleEntry[]) => T): Promise<T> {
  return withStoreLock(async () => {
    const snapshot = await prepareSplitUnlocked();
    requireWritable("both", snapshot);
    const combined = [...snapshot.active, ...snapshot.trash];
    const result = fn(combined);
    const final = {
      active: combined.filter((entry) => entry.deletedAt === null),
      trash: combined.filter((entry) => entry.deletedAt !== null),
    };
    await writeStores(["trash", "active"], final);
    return result;
  });
}

/** Domain-1 helper: the entry a legacy client id already created, if any. */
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

/** Moves an active entry to the trash store, destination-first, under the shared lock. */
export async function moveEntryToTrash(id: string, expectedUpdatedAt: string): Promise<TrashMutationResult> {
  return withStoreLock(async () => {
    const snapshot = await prepareSplitUnlocked();
    requireWritable("both", snapshot);
    const index = snapshot.active.findIndex((entry) => entry.id === id && entry.deletedAt === null);
    if (index < 0) return { type: "not-found" };
    const current = snapshot.active[index]!;
    if (current.updatedAt !== expectedUpdatedAt) return { type: "conflict", entry: current };

    const now = new Date().toISOString();
    const moved: ScheduleEntry = { ...current, deletedAt: now, updatedAt: now };
    const active = snapshot.active.filter((entry) => entry.id !== id);
    const trash = [...snapshot.trash.filter((entry) => entry.id !== id), moved];
    await writeStores(["trash", "active"], { trash, active });
    return { type: "ok", entry: moved };
  });
}

/** Restores a trashed entry into the active store, destination-first, under the shared lock. */
export async function restoreEntryFromTrash(id: string, expectedUpdatedAt: string): Promise<TrashMutationResult> {
  return withStoreLock(async () => {
    const snapshot = await prepareSplitUnlocked();
    requireWritable("both", snapshot);
    const index = snapshot.trash.findIndex((entry) => entry.id === id && entry.deletedAt !== null);
    if (index < 0) return { type: "not-found" };
    const current = snapshot.trash[index]!;
    if (current.updatedAt !== expectedUpdatedAt) return { type: "conflict", entry: current };

    const now = new Date().toISOString();
    const restored: ScheduleEntry = { ...cloneEntries([current])[0]!, deletedAt: null, updatedAt: now };
    const trash = snapshot.trash.filter((entry) => entry.id !== id);
    const active = [...snapshot.active.filter((entry) => entry.id !== id), restored];
    await writeStores(["active", "trash"], { active, trash });
    return { type: "ok", entry: restored };
  });
}

/** Permanently deletes one trashed entry from the trash store only. */
export async function deleteEntryPermanentlyFromTrash(
  id: string,
  expectedUpdatedAt: string,
): Promise<TrashMutationResult> {
  return withStoreLock(async () => {
    const snapshot = await prepareSplitUnlocked();
    requireWritable("trash", snapshot);
    const result = deleteTrashedEntryPermanently(snapshot.trash, id, expectedUpdatedAt);
    if (result.type === "ok") await writeStores(["trash"], { trash: snapshot.trash });
    return result;
  });
}

/** Permanently deletes all trashed entries from the trash store only. */
export async function emptyTrashStore(): Promise<number> {
  return withStoreLock(async () => {
    const snapshot = await prepareSplitUnlocked();
    requireWritable("trash", snapshot);
    const removed = emptyTrashedEntries(snapshot.trash);
    if (removed > 0) await writeStores(["trash"], { trash: snapshot.trash });
    return removed;
  });
}
