/**
 * Domain-1 schedule entries: ~/.use-code-cli/schedule.json (active) and
 * schedule-trash.json (trashed). User-created entries and their per-occurrence
 * completions. Transcript-derived Claude loops and monitors are projections and
 * must never be written here.
 *
 * Writes are serialized (60 s stale lock), atomic (temp file + fsync + rename +
 * best-effort dir fsync), and leave a `.bak` snapshot. A malformed file is
 * quarantined and the store either recovers from `.bak` or turns read-only.
 */
import { join } from "node:path";
import { withLock } from "../file-lock";
import { useCodeCliDir } from "../state-paths";
import { createJsonStore } from "./helper/json-store";
import {
  deleteTrashedEntryPermanently,
  emptyTrashedEntries,
  isScheduleEntry,
  type ScheduleEntry,
  type TrashMutationResult,
} from "./helper/schedule-entry";
import type { Store, StoreState } from "./helper/store-type";

// v3 adds per-occurrence dispatch markers (`dispatches`). parseEntries applies a
// {} default to v2 entries before validation; the version selects no migration
// path and every entry is still validated in full.
export const SCHEDULE_STORE_VERSION = 3;
const LOCK_STALE_MS = 60_000;
const LOCK_FILE = "schedule.lock";

interface ScheduleStoreFile {
  version: typeof SCHEDULE_STORE_VERSION;
  generator: "use-code-cli";
  updatedAt: string;
  entries: ScheduleEntry[];
}

export interface ScheduleStoreRead {
  entries: ScheduleEntry[];
  recovery: { state: StoreState; writesPaused: boolean };
}

export class ScheduleStoreCorruptError extends Error {
  readonly code = "SCHEDULE_STORE_CORRUPT";
  constructor() {
    super("Schedule storage is corrupt; writes are paused until it is resolved.");
    this.name = "ScheduleStoreCorruptError";
  }
}

type Recovery = ScheduleStoreRead["recovery"];
type StoreKind = "active" | "trash";

interface SplitSnapshot {
  active: ScheduleEntry[];
  trash: ScheduleEntry[];
  activeRecovery: Recovery;
  trashRecovery: Recovery;
}

function applyEntryDefaults(entries: unknown[]): void {
  for (const value of entries) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    // v2 entries predate dispatch markers. This is a schema default, not an
    // alias: a present-but-invalid `dispatches` value still fails validation.
    if (entry.dispatches === undefined) entry.dispatches = {};
    // Entries written before the system-owned sessionId existed default to
    // null; a present-but-invalid value still fails validation below.
    if (entry.sessionId === undefined) entry.sessionId = null;
  }
}

function parseEntries(value: unknown): ScheduleEntry[] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.entries)) return undefined;
  applyEntryDefaults(record.entries);
  // Reject the whole file rather than filter: dropping an unrecognised entry
  // (an older schema, a hand edit) would let the next write persist the loss.
  if (!record.entries.every(isScheduleEntry)) return undefined;
  return record.entries;
}

function encodeEntries(entries: ScheduleEntry[]): ScheduleStoreFile {
  return {
    version: SCHEDULE_STORE_VERSION,
    generator: "use-code-cli",
    updatedAt: new Date().toISOString(),
    entries,
  };
}

/** Both files share LOCK_FILE: a move between them must be one critical section. */
function scheduleFileStore(name: string): Store<ScheduleEntry[]> {
  return createJsonStore<ScheduleEntry[]>({
    name,
    lock: LOCK_FILE,
    parse: parseEntries,
    empty: () => [],
    expected: "a schedule store",
    encode: encodeEntries,
    backup: true,
    lockStaleMs: LOCK_STALE_MS,
  });
}

/**
 * Change entries through the functions below: they hold the shared lock across
 * both files and keep trashed entries out of the active one. A direct
 * write() skips both.
 */
export const scheduleStore: Store<ScheduleEntry[]> = scheduleFileStore("schedule.json");
export const scheduleTrashStore: Store<ScheduleEntry[]> = scheduleFileStore("schedule-trash.json");

const stores: Record<StoreKind, Store<ScheduleEntry[]>> = { active: scheduleStore, trash: scheduleTrashStore };

/** Each file recovers from its own `.bak`; with neither usable, its writes stay paused. */
function readStore(kind: StoreKind): ScheduleStoreRead {
  const { data, state } = stores[kind].load();
  return { entries: data, recovery: { state, writesPaused: state === "corrupt" } };
}

function cloneEntries(entries: ScheduleEntry[]): ScheduleEntry[] {
  return JSON.parse(JSON.stringify(entries)) as ScheduleEntry[];
}

function writeStores(
  order: StoreKind[],
  data: { active?: ScheduleEntry[]; trash?: ScheduleEntry[] },
): void {
  for (const kind of order) {
    const entries = kind === "active" ? data.active : data.trash;
    if (entries) stores[kind].write(entries);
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
 * move trashed entries out of the active file. The move is skipped when the
 * trash store is unhealthy; active-only work then remains available.
 */
function prepareSplitUnlocked(): SplitSnapshot {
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

    const trashed = active.filter((entry) => entry.deletedAt !== null);
    if (trashed.length > 0) {
      const trashedIds = new Set(trashed.map((entry) => entry.id));
      for (const entry of trashed) {
        const index = trash.findIndex((candidate) => candidate.id === entry.id);
        if (index < 0) {
          trash.push(entry);
        } else {
          const existing = trash[index]!;
          if (Date.parse(entry.updatedAt) > Date.parse(existing.updatedAt)) trash[index] = entry;
        }
      }
      active = active.filter((entry) => !trashedIds.has(entry.id));
      changed = true;
    }
  }

  // Destination first: migrated/duplicated entries land in trash before the
  // active copy is removed.
  if (changed) writeStores(["trash", "active"], { trash, active });

  return {
    active,
    trash,
    activeRecovery: activeRead.recovery,
    trashRecovery: trashRead.recovery,
  };
}

function withStoreLock<T>(fn: () => T | Promise<T>): Promise<T> {
  return withLock(join(useCodeCliDir(), LOCK_FILE), fn, { staleMs: LOCK_STALE_MS });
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

/** Active-only mutation; preserves trashed entries if migration is blocked. */
export async function mutateActiveScheduleStore<T>(fn: (entries: ScheduleEntry[]) => T): Promise<T> {
  return withStoreLock(async () => {
    const snapshot = prepareSplitUnlocked();
    requireWritable("active", snapshot);
    const active = snapshot.active.filter((entry) => entry.deletedAt === null);
    const preserved = snapshot.active.filter((entry) => entry.deletedAt !== null);
    const result = fn(active);
    writeStores(["active"], { active: [...active, ...preserved] });
    return result;
  });
}

/** Trash-only mutation; active-store health is irrelevant. */
export async function mutateTrashScheduleStore<T>(fn: (entries: ScheduleEntry[]) => T): Promise<T> {
  return withStoreLock(async () => {
    const snapshot = prepareSplitUnlocked();
    requireWritable("trash", snapshot);
    const trash = snapshot.trash.filter((entry) => entry.deletedAt !== null);
    const result = fn(trash);
    writeStores(["trash"], { trash });
    return result;
  });
}

/** Compatibility mutation over a combined draft; requires both stores healthy. */
export async function mutateScheduleStore<T>(fn: (entries: ScheduleEntry[]) => T): Promise<T> {
  return withStoreLock(async () => {
    const snapshot = prepareSplitUnlocked();
    requireWritable("both", snapshot);
    const combined = [...snapshot.active, ...snapshot.trash];
    const result = fn(combined);
    const final = {
      active: combined.filter((entry) => entry.deletedAt === null),
      trash: combined.filter((entry) => entry.deletedAt !== null),
    };
    writeStores(["trash", "active"], final);
    return result;
  });
}

/** Moves an active entry to the trash store, destination-first, under the shared lock. */
export async function moveEntryToTrash(id: string, expectedUpdatedAt: string): Promise<TrashMutationResult> {
  return withStoreLock(async () => {
    const snapshot = prepareSplitUnlocked();
    requireWritable("both", snapshot);
    const index = snapshot.active.findIndex((entry) => entry.id === id && entry.deletedAt === null);
    if (index < 0) return { type: "not-found" };
    const current = snapshot.active[index]!;
    if (current.updatedAt !== expectedUpdatedAt) return { type: "conflict", entry: current };

    const now = new Date().toISOString();
    const moved: ScheduleEntry = { ...current, deletedAt: now, updatedAt: now };
    const active = snapshot.active.filter((entry) => entry.id !== id);
    const trash = [...snapshot.trash.filter((entry) => entry.id !== id), moved];
    writeStores(["trash", "active"], { trash, active });
    return { type: "ok", entry: moved };
  });
}

/** Restores a trashed entry into the active store, destination-first, under the shared lock. */
export async function restoreEntryFromTrash(id: string, expectedUpdatedAt: string): Promise<TrashMutationResult> {
  return withStoreLock(async () => {
    const snapshot = prepareSplitUnlocked();
    requireWritable("both", snapshot);
    const index = snapshot.trash.findIndex((entry) => entry.id === id && entry.deletedAt !== null);
    if (index < 0) return { type: "not-found" };
    const current = snapshot.trash[index]!;
    if (current.updatedAt !== expectedUpdatedAt) return { type: "conflict", entry: current };

    const now = new Date().toISOString();
    const restored: ScheduleEntry = { ...cloneEntries([current])[0]!, deletedAt: null, updatedAt: now };
    const trash = snapshot.trash.filter((entry) => entry.id !== id);
    const active = [...snapshot.active.filter((entry) => entry.id !== id), restored];
    writeStores(["active", "trash"], { active, trash });
    return { type: "ok", entry: restored };
  });
}

/** Permanently deletes one trashed entry from the trash store only. */
export async function deleteEntryPermanentlyFromTrash(
  id: string,
  expectedUpdatedAt: string,
): Promise<TrashMutationResult> {
  return withStoreLock(async () => {
    const snapshot = prepareSplitUnlocked();
    requireWritable("trash", snapshot);
    const result = deleteTrashedEntryPermanently(snapshot.trash, id, expectedUpdatedAt);
    if (result.type === "ok") writeStores(["trash"], { trash: snapshot.trash });
    return result;
  });
}

/** Permanently deletes all trashed entries from the trash store only. */
export async function emptyTrashStore(): Promise<number> {
  return withStoreLock(async () => {
    const snapshot = prepareSplitUnlocked();
    requireWritable("trash", snapshot);
    const removed = emptyTrashedEntries(snapshot.trash);
    if (removed > 0) writeStores(["trash"], { trash: snapshot.trash });
    return removed;
  });
}
