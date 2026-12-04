import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { withLock } from "./file-lock";
import { isUploaded } from "./uploads";
import { redactSecrets } from "./tunnel-redact";

const PUSH_INBOX_STORE_VERSION = 1;
export const PUSH_INBOX_MAX_ENTRIES = 500;
const PUSH_INBOX_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const TITLE_MAX_CHARS = 512;
const BODY_MAX_CHARS = 4096;
const URL_MAX_CHARS = 2048;

export type PushInboxSource =
  | "schedule"
  | "session"
  | "tunnel"
  | "system"
  | "push-web"
  | "unknown";

const SOURCES = new Set<PushInboxSource>([
  "schedule", "session", "tunnel", "system", "push-web", "unknown",
]);

export interface PushInboxItem {
  id: string;
  title: string;
  body?: string;
  image?: string;
  url?: string;
  source: PushInboxSource;
  createdAt: number;
  readAt?: number | null;
  deletedAt?: number | null;
  payloadVersion: 1;
}

export interface PushInboxStoreFile {
  version: typeof PUSH_INBOX_STORE_VERSION;
  updatedAt: string;
  entries: PushInboxItem[];
}

/** Raw input is unknown because notify callers may forward untyped payloads. */
export interface PushInboxRecordInput {
  title: unknown;
  body?: unknown;
  image?: unknown;
  url?: unknown;
  source?: unknown;
}

export type PushInboxStatus = "active" | "trash" | "all";
export type PushInboxTarget = string[] | { all: true };

export interface ListInboxOptions {
  status?: PushInboxStatus;
  limit?: number;
  cursor?: string | null;
}

export interface InboxListResult {
  items: PushInboxItem[];
  nextCursor: string | null;
  unreadCount: number;
  totalActive: number;
  totalTrash: number;
}

export interface InboxCounts {
  unreadCount: number;
  totalActive: number;
  totalTrash: number;
}

function stateDir(): string {
  return join(process.env.HOME || homedir(), ".use-code-cli");
}

function storePath(): string {
  return join(stateDir(), "push-inbox.json");
}

function lockFile(): string {
  return `${storePath()}.lock`;
}

function emptyStore(): PushInboxStoreFile {
  return { version: PUSH_INBOX_STORE_VERSION, updatedAt: new Date(0).toISOString(), entries: [] };
}

function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function cleanText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  // Secret masking runs before truncation so a token cannot survive in a
  // truncated fragment of a longer string.
  const cleaned = redactSecrets(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, maxChars) : undefined;
}

function cleanImage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return isUploaded(trimmed) ? trimmed : undefined;
}

/** Same-origin relative paths only, plus origins explicitly allowlisted by the
 * operator. Absolute URLs are not silently trusted: they become open redirects. */
function cleanUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > URL_MAX_CHARS) return undefined;
  if (/[\s<>\\]/.test(trimmed) || redactSecrets(trimmed) !== trimmed) return undefined;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const allowlist = (process.env.PUSH_INBOX_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((entry) => entry.trim().replace(/\/$/, ""))
      .filter(Boolean);
    return allowlist.includes(parsed.origin) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function cleanSource(value: unknown): PushInboxSource {
  return typeof value === "string" && SOURCES.has(value as PushInboxSource)
    ? value as PushInboxSource
    : "unknown";
}

function isStoredItem(value: unknown): value is PushInboxItem {
  const item = asRecord(value);
  return (
    typeof item.id === "string" && item.id.length > 0 &&
    typeof item.title === "string" && item.title.length > 0 &&
    typeof item.source === "string" && SOURCES.has(item.source as PushInboxSource) &&
    isEpoch(item.createdAt) &&
    item.payloadVersion === PUSH_INBOX_STORE_VERSION &&
    (item.body === undefined || typeof item.body === "string") &&
    (item.image === undefined || typeof item.image === "string") &&
    (item.url === undefined || typeof item.url === "string") &&
    (item.readAt === undefined || item.readAt === null || isEpoch(item.readAt)) &&
    (item.deletedAt === undefined || item.deletedAt === null || isEpoch(item.deletedAt))
  );
}

/** Re-validate persisted optional fields: a hand-edited store must not make a
 * bad image path or external URL renderable later. */
function sanitizeStoredItem(value: PushInboxItem): PushInboxItem {
  const item: PushInboxItem = { ...value };
  if (item.image !== undefined) {
    const image = cleanImage(item.image);
    if (image === undefined) delete item.image;
    else item.image = image;
  }
  if (item.url !== undefined) {
    const url = cleanUrl(item.url);
    if (url === undefined) delete item.url;
    else item.url = url;
  }
  return item;
}

/** Missing, empty, malformed, or wrong-version files degrade to an empty
 * store. Parsing never throws into callers. */
export async function readStore(): Promise<PushInboxStoreFile> {
  let raw: string;
  try {
    raw = readFileSync(storePath(), "utf8");
  } catch {
    return emptyStore();
  }
  if (!raw.trim()) return emptyStore();
  try {
    const parsed: unknown = JSON.parse(raw);
    const record = asRecord(parsed);
    if (record.version !== PUSH_INBOX_STORE_VERSION || !Array.isArray(record.entries)) {
      return emptyStore();
    }
    const entries = record.entries
      .filter(isStoredItem)
      .map((item) => sanitizeStoredItem(item));
    return {
      version: PUSH_INBOX_STORE_VERSION,
      updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString(),
      entries,
    };
  } catch {
    return emptyStore();
  }
}

async function writeStore(
  store: PushInboxStoreFile,
  options: { dropBackup?: boolean } = {},
): Promise<void> {
  const dir = stateDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = storePath();
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  const handle = await open(tmp, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(store, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // Best-effort snapshot: a rename failure must never leave a half-written
  // store, and a previous good copy remains available for manual recovery.
  // A commit that intentionally removed entries drops the snapshot instead of
  // copying it forward, so deleted content does not survive in the backup.
  if (!options.dropBackup) {
    try { await copyFile(path, `${path}.bak`); } catch {}
  }
  await rename(tmp, path);
  if (options.dropBackup) {
    try { await unlink(`${path}.bak`); } catch {}
  }
}

function compareNewest(a: PushInboxItem, b: PushInboxItem): number {
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  return b.id.localeCompare(a.id);
}

function sortNewest(entries: PushInboxItem[]): PushInboxItem[] {
  return [...entries].sort(compareNewest);
}

/** Apply both retention rules. `protectId` keeps a just-created record even if
 * a hand-edited store contains future-dated entries that would outrank it. */
function applyRetention(entries: PushInboxItem[], now: number, protectId?: string): PushInboxItem[] {
  const cutoff = now - PUSH_INBOX_MAX_AGE_MS;
  const kept = entries.filter((item) => item.id === protectId || item.createdAt >= cutoff);
  if (kept.length <= PUSH_INBOX_MAX_ENTRIES) return kept;
  const protectedItem = protectId ? kept.find((item) => item.id === protectId) : undefined;
  const rankable = protectedItem ? kept.filter((item) => item.id !== protectId) : kept;
  const selected = sortNewest(rankable).slice(
    0,
    PUSH_INBOX_MAX_ENTRIES - (protectedItem ? 1 : 0),
  );
  return protectedItem ? [protectedItem, ...selected] : selected;
}

interface CommitOptions {
  protectId?: string;
  /** Entries the store held before this commit, used to detect removals so the
   * backup snapshot never keeps content a commit deleted. */
  previous?: PushInboxItem[];
}

async function commit(
  entries: PushInboxItem[],
  now: number,
  options: CommitOptions = {},
): Promise<void> {
  const next = applyRetention(entries, now, options.protectId);
  const nextIds = new Set(next.map((item) => item.id));
  const removed = options.previous?.some((item) => !nextIds.has(item.id)) ?? false;
  await writeStore({
    version: PUSH_INBOX_STORE_VERSION,
    updatedAt: new Date(now).toISOString(),
    entries: next,
  }, { dropBackup: removed });
}

function encodeCursor(item: PushInboxItem): string {
  return Buffer.from(`${item.createdAt}:${item.id}`, "utf8").toString("base64url");
}

/** Ids come from the store, not from a fixed shape: a hand-edited or migrated
 * entry may use any non-empty id, and pagination must still continue past it. */
function decodeCursor(cursor: string): { createdAt: number; id: string } {
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const separator = decoded.indexOf(":");
  const rawCreatedAt = separator < 0 ? "" : decoded.slice(0, separator);
  const id = separator < 0 ? "" : decoded.slice(separator + 1);
  if (!/^\d+$/.test(rawCreatedAt) || !id || id.length > 256) {
    throw new Error("invalid inbox cursor");
  }
  const createdAt = Number(rawCreatedAt);
  if (!isEpoch(createdAt)) throw new Error("invalid inbox cursor");
  return { createdAt, id };
}

/** Descending lists continue with items older than the last item on the page. */
function isOlderThanCursor(
  item: PushInboxItem,
  cursor: { createdAt: number; id: string },
): boolean {
  if (item.createdAt !== cursor.createdAt) return item.createdAt < cursor.createdAt;
  return item.id.localeCompare(cursor.id) < 0;
}

function matchesStatus(item: PushInboxItem, status: PushInboxStatus): boolean {
  if (status === "all") return true;
  return status === "trash" ? item.deletedAt != null : item.deletedAt == null;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return 50;
  if (!Number.isInteger(limit) || limit < 1) throw new Error("invalid inbox limit");
  return Math.min(limit, 100);
}

function countsOf(entries: PushInboxItem[]): InboxCounts {
  const active = entries.filter((item) => item.deletedAt == null);
  return {
    unreadCount: active.filter((item) => item.readAt == null).length,
    totalActive: active.length,
    totalTrash: entries.length - active.length,
  };
}

/** Newest-first list with keyset pagination. Counters always describe the
 * whole store, not just the requested page. */
export async function listInbox(options: ListInboxOptions = {}): Promise<InboxListResult> {
  const status = options.status ?? "active";
  if (!["active", "trash", "all"].includes(status)) throw new Error("invalid inbox status");
  const limit = normalizeLimit(options.limit);
  const cursor = options.cursor ? decodeCursor(options.cursor) : null;
  const entries = sortNewest((await readStore()).entries);
  const visible = entries.filter((item) => matchesStatus(item, status));
  const start = cursor
    ? visible.findIndex((item) => isOlderThanCursor(item, cursor))
    : 0;
  const items = start < 0 ? [] : visible.slice(start, start + limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: last && start + limit < visible.length ? encodeCursor(last) : null,
    ...countsOf(entries),
  };
}

export async function getInboxCounts(): Promise<InboxCounts> {
  return countsOf((await readStore()).entries);
}

/** Persist a notification record. The record is written regardless of whether
 * push delivery succeeds or has subscribers — the inbox is the durable log. */
export async function appendInboxRecord(
  input: PushInboxRecordInput,
  now: number = Date.now(),
): Promise<PushInboxItem> {
  if (!isEpoch(now)) throw new Error("invalid inbox timestamp");
  const raw = asRecord(input);
  const item: PushInboxItem = {
    id: randomUUID(),
    title: cleanText(raw.title, TITLE_MAX_CHARS) ?? "Notification",
    source: cleanSource(raw.source),
    createdAt: now,
    payloadVersion: PUSH_INBOX_STORE_VERSION,
  };
  const body = cleanText(raw.body, BODY_MAX_CHARS);
  if (body !== undefined) item.body = body;
  const image = cleanImage(raw.image);
  if (image !== undefined) item.image = image;
  const url = cleanUrl(raw.url);
  if (url !== undefined) item.url = url;

  await withLock(lockFile(), async () => {
    const store = await readStore();
    await commit([...store.entries, item], now, { protectId: item.id, previous: store.entries });
  });
  return item;
}

function targetIds(entries: PushInboxItem[], target: PushInboxTarget, status: PushInboxStatus): string[] {
  if (target && typeof target === "object" && !Array.isArray(target)) {
    if (target.all !== true) throw new Error("invalid inbox target");
    return entries.filter((item) => matchesStatus(item, status)).map((item) => item.id);
  }
  if (!Array.isArray(target)) throw new Error("ids required");
  return target.filter((id): id is string => typeof id === "string" && id.length > 0);
}

async function updateItems(
  target: PushInboxTarget,
  status: PushInboxStatus,
  change: (item: PushInboxItem, now: number) => PushInboxItem | null,
  now: number,
): Promise<number> {
  if (!isEpoch(now)) throw new Error("invalid inbox timestamp");
  return withLock(lockFile(), async () => {
    const store = await readStore();
    const ids = new Set(targetIds(store.entries, target, status));
    let updated = 0;
    const entries = store.entries.map((item) => {
      if (!ids.has(item.id) || !matchesStatus(item, status)) return item;
      const next = change(item, now);
      if (next === item || next === null) return item;
      updated += 1;
      return next;
    });
    if (updated > 0) await commit(entries, now, { previous: store.entries });
    return updated;
  });
}

/** Mark active items read. `{ all: true }` applies to every active item. */
export async function markRead(target: PushInboxTarget, now: number = Date.now()): Promise<number> {
  return updateItems(target, "active", (item, at) =>
    item.readAt == null ? { ...item, readAt: at } : item, now);
}

/** Mark active items unread; already-unread items are left untouched. */
export async function markUnread(ids: string[]): Promise<number> {
  return updateItems(ids, "active", (item) =>
    item.readAt == null ? item : { ...item, readAt: null }, Date.now());
}

/** Delete means soft-delete: the item moves to notification trash. */
export async function softDelete(target: PushInboxTarget, now: number = Date.now()): Promise<number> {
  return updateItems(target, "active", (item, at) =>
    ({ ...item, deletedAt: at }), now);
}

/** Restore trashed items to the active inbox as unread. */
export async function restoreFromTrash(ids: string[]): Promise<number> {
  return updateItems(ids, "trash", (item) =>
    ({ ...item, deletedAt: null, readAt: null }), Date.now());
}

/** Empty only the notification trash; active inbox items are untouched. */
export async function emptyNotificationTrash(): Promise<number> {
  return withLock(lockFile(), async () => {
    const store = await readStore();
    const kept = store.entries.filter((item) => item.deletedAt == null);
    const removed = store.entries.length - kept.length;
    if (removed > 0) await commit(kept, Date.now(), { previous: store.entries });
    return removed;
  });
}
