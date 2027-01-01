import type {
  ITerminalInitOnlyOptions,
  ITerminalOptions,
  Terminal,
} from "@xterm/headless";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useCodeCliDir } from "./state-paths";
import { writeFileAtomicSync } from "./atomic-write";
import { withLock } from "./file-lock";
import { removeFinalScreenSidecar } from "./pty-final-frame";

// Live PTY jobs: jobId -> { proc, log? }. Both foreground (streamed) and
// background (logged) jobs register here so the browser can send keystrokes
// via /my/api/pty/input. A job leaves the registry once its final frame is
// captured and its screen is disposed.
const jobs = new Map<string, PtyJob>();

// The last rendered frame survives briefly after exit so the screen route can
// report a true final frame instead of a 404.
const FINAL_SCREEN_TTL_MS = 30_000;

const MAX_FINAL_SCREENS = 32;

const finalScreens = new Map<string, { screen: string; at: number }>();

const terminals = new WeakMap<object, ScreenBuffer>();

const rawStreams = new WeakMap<object, RawStreamBuffer>();

const streamHubs = new WeakMap<object, StreamHub>();

let terminalConstructor: TerminalConstructor | undefined;

let terminalLoadCount = 0;

let terminalConstructorOverride: TerminalConstructor | undefined;

let bunSpawnForTests: ((argv: string[], options: any) => any) | undefined;

// Attach consumes a bounded raw byte stream so ANSI redraws survive; a stale
// cursor gets a reset frame instead of a silently corrupted terminal.
export const PTY_STREAM_RESET_FRAME = "\x1b[2J\x1b[H";

const DEFAULT_MAX_RAW_STREAM_BYTES = 2 * 1024 * 1024;

let maxRawStreamBytes = DEFAULT_MAX_RAW_STREAM_BYTES;

const DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES = 512 * 1024;

let maxSubscriberQueueBytes = DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES;

let sharedFrameEncodes = 0;

let sharedFrameUses = 0;

let fallbackFrameUses = 0;

// Bound the replay retained for a job whose screen is never requested.
const DEFAULT_MAX_SCREEN_REPLAY_BYTES = 1 * 1024 * 1024;

let maxScreenReplayBytes = DEFAULT_MAX_SCREEN_REPLAY_BYTES;

const REPLAY_COMPACT_HEAD = 1024;

const SCREEN_IDLE_TTL_MS = 30_000;

// Headless scrollback: keeps a finished command's whole page in the buffer so
// the post-exit frame is not truncated to the 40-row viewport. 16 live jobs max
// keeps the worst-case memory bounded.
const SCREEN_SCROLLBACK = 1000;

let jobSeq = 0;

// Test-only bypass for unit tests that exercise the in-memory registry.
// Production keeps filesystem persistence enabled; callers that disable it
// must restore the previous value when the test finishes.
let persistJobs = true;

let memoryRecords: PtyJobRecord[] = [];

// Test-only: shorten the idle window so screen disposal is quick to assert.
let screenIdleTtlMs = SCREEN_IDLE_TTL_MS;

let perfStatsEnabled = false;

const perfStats: MutablePtyPerfStats = {
  dataChunks: 0,
  dataBytes: 0,
  outputFlushes: 0,
  outputFlushBatches: 0,
  outputFlushMs: 0,
  persistUpdates: 0,
  persistFlushes: 0,
  persistMs: 0,
  listJobsCalls: 0,
  listJobsMs: 0,
  controlFastHits: 0,
  controlFallbacks: 0,
};

const statePathsCache = new Map<string, CachedStatePaths>();

const JOURNAL_SNAPSHOT_EVERY = 100;

const DEFAULT_JOURNAL_SNAPSHOT_BYTES = 256 * 1024;

let journalSnapshotBytes = DEFAULT_JOURNAL_SNAPSHOT_BYTES;

let journalUpdateCount = 0;

let journalCompactCooldown = 0;

// Registrations and exits often arrive in bursts. Coalesce their state updates
// into one locked read-modify-write instead of one disk write per event.
const PERSIST_FLUSH_MS = 50;

let pendingUpdates: PersistedUpdate[] = [];

let flushTimer: ReturnType<typeof setTimeout> | undefined;

let flushChain: Promise<void> = Promise.resolve();

// Bounds shared by the control socket, resizeJobTerminal and the web resize
// route, so the route rejects exactly the sizes the job itself would.
export const MIN_TERMINAL_DIM = 1;

export const MAX_TERMINAL_DIM = 1000;

const CONTROL_TIMEOUT_MS = 2000;

// Server-side screen wait must finish inside the client control timeout, which
// also covers connect + request delivery, so the partial-frame fallback reaches
// the client instead of racing its 504.
const SCREEN_READY_TIMEOUT_MS = CONTROL_TIMEOUT_MS - 500;

const MAX_CONTROL_INPUT = 131_072;

// Stop escalation: SIGTERM, then SIGKILL if the job is still alive after the
// grace period. The whole budget stays well inside CONTROL_TIMEOUT_MS.
const STOP_TERM_GRACE_MS = 400;
const STOP_POLL_MS = 25;

const MAX_CONTROL_REPLY_BYTES = 8 * 1024 * 1024;

const JOB_RETENTION_MS = 60 * 60 * 1000;

let exitFlushPromise: Promise<void> | null = null;

// Per-job promise that settles once the exit finalize (final frame capture,
// screen dispose, journal exit update) is done. A detached pty-host awaits it
// before exiting, otherwise the journal can miss the exit code and the
// final-frame sidecar is written after the host is already gone.
const finalizedJobs = new Map<string, Promise<void>>();

export const MAX_LIVE_JOBS = 16;

let logSeq = 0;

export type PtyProc = Bun.Subprocess & {
  terminal: NonNullable<Bun.Subprocess["terminal"]>;
};

interface ControlSocket {
  server: Server;
  path: string;
  hub?: StreamHub;
}

// The xterm frame is only needed by pty-screen. Keeping a lazy handle avoids
// parsing every PTY chunk for jobs nobody inspects.
interface ScreenBuffer {
  ensure(): Terminal;
  getRenderedScreen(full?: boolean): string;
  // Bounded wait for writes queued before the call, then renders. A first read
  // must not return an empty frame; on timeout the last complete frame wins.
  // `full` reads the whole normal buffer (finished jobs), not the viewport.
  getRenderedScreenAsync(timeoutMs: number, full?: boolean): Promise<string>;
  // Track the PTY size. A not-yet-materialized screen keeps the dims for the
  // next ensure(); a materialized one resizes xterm so redraws parse at the
  // new width (attach resizes the PTY but not this buffer otherwise).
  resize(cols: number, rows: number): void;
  // True once a reader has forced the xterm buffer into existence. Exit only
  // snapshots jobs somebody was actually watching.
  materialized(): boolean;
  replayBytes(): number;
  renderCount: number;
  dispose(): void;
}

interface RawStreamBuffer {
  append(data: Uint8Array): Uint8Array;
  read(cursor: number): { cursor: number; data: Uint8Array; reset: boolean };
  snapshot(): { cursor: number; data: Uint8Array };
  // Newest retained chunks totalling at most `limit` bytes. Whole leading
  // chunks are dropped so a replay never starts mid escape sequence.
  retainedTail(limit: number): Uint8Array[];
  end(): number;
}

interface StreamFrame {
  cursor: number;
  data: Uint8Array;
  reset: boolean;
  payload?: string;
}

interface StreamSubscriber {
  socket: Socket;
  cursor: number;
  queue: StreamFrame[];
  queuedBytes: number;
  writing: boolean;
  closed: boolean;
}

interface StreamHub {
  publish(data: Uint8Array): void;
  subscribe(socket: Socket, cursor: number): () => void;
  closeAll(): void;
  count(): number;
}

interface PtyJob {
  proc: Bun.Subprocess;
  log?: string;
  control?: ControlSocket;
  screen?: ScreenBuffer;
  kind?: string;
}

interface PtyJobRecord {
  jobId: string;
  pid: number;
  log?: string;
  cwd?: string;
  command?: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  background?: boolean;
  spawnMode?: "fast" | "shell";
  // "session" and "session-resume" mark agent jobs that stay live for the
  // whole session; they do not count against MAX_LIVE_JOBS.
  kind?: string;
  controlPath?: string;
  // Who owns the PTY: "cli" (detached pty-host) or "server" (in-process spawnPty,
  // legacy). Additive/optional so older journal records stay valid.
  owner?: "cli" | "server";
}

type TerminalConstructor = new (
  options: ITerminalOptions & ITerminalInitOnlyOptions
) => Terminal;

interface PtyPerfStats {
  readonly dataChunks: number;
  readonly dataBytes: number;
  readonly outputFlushes: number;
  readonly outputFlushBatches: number;
  readonly outputFlushMs: number;
  readonly persistUpdates: number;
  readonly persistFlushes: number;
  readonly persistMs: number;
  readonly listJobsCalls: number;
  readonly listJobsMs: number;
  readonly controlFastHits: number;
  readonly controlFallbacks: number;
}

type MutablePtyPerfStats = { -readonly [K in keyof PtyPerfStats]: number };

type CachedStatePaths = {
  stateDir: string;
  jobsFile: string;
  jobsLock: string;
  journalFile: string;
};

type PtyJournalEvent =
  | { v: 1; at: number; op: "upsert"; record: PtyJobRecord }
  | { v: 1; at: number; op: "delete"; jobId: string }
  | { v: 1; at: number; op: "snapshot"; records: PtyJobRecord[] };

type JournalLine = {
  v?: unknown;
  at?: unknown;
  op?: unknown;
  record?: unknown;
  jobId?: unknown;
  records?: unknown;
};

type PersistedUpdate = (records: PtyJobRecord[]) => void;

interface SpawnPtyOptions {
  fast?: boolean;
  argv?: string[];
  env?: Record<string, string>;
  batchOutput?: boolean;
  cols?: number;
  rows?: number;
}

// A persisted job record cannot carry a subprocess handle across CLI processes.
// This socket lets a later process read the screen or deliver keystrokes to the
// owning process.
type ControlRequest =
  | { type: "screen" }
  | { type: "input"; data: string }
  | { type: "stream"; cursor: number }
  | { type: "subscribe"; cursor: number }
  | { type: "resize"; cols: number; rows: number }
  | { type: "stop" };

export type JobStreamResult =
  | { kind: "frame"; cursor: number; data: Uint8Array; reset: boolean }
  | { kind: "unsupported" }
  | { kind: "error"; message: string; statusCode: number };

export interface JobStreamFrame {
  cursor: number;
  data: Uint8Array;
  reset: boolean;
}

export type JobStreamEvent =
  | { kind: "frame"; frame: JobStreamFrame }
  | { kind: "unsupported" }
  | { kind: "error"; message: string; statusCode: number }
  | { kind: "close" };

export interface JobStreamSubscription {
  close(): void;
}

interface JobResizeResult {
  ok: boolean;
  statusCode: number;
  message?: string;
}

export interface ControlTarget {
  pid: number;
  controlPath: string;
  reachable: boolean;
  // Job log beside which a detached host writes its final-frame sidecar.
  logPath?: string;
}

export interface StopJobDeps {
  listJobs?: typeof listJobs;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep?: (ms: number) => Promise<void> | void;
  localProc?: () =>
    | { pid: number; exitCode: number | null; exited: Promise<number> }
    | undefined;
  stopViaControl?: typeof stopJobViaControl;
  exists?: (path: string) => boolean;
}

type StopJobResult =
  | { ok: true; jobId: string; pid: number }
  | { ok: false; reason: "not-found" | "exited" | "error"; message: string };

export function setTerminalConstructorForTests(
  ctor: TerminalConstructor | undefined
): void {
  terminalConstructorOverride = ctor;
}

export function setBunSpawnForTests(
  fn: ((argv: string[], options: any) => any) | undefined
): void {
  bunSpawnForTests = fn;
}

function loadTerminalConstructor(): TerminalConstructor {
  if (terminalConstructorOverride) return terminalConstructorOverride;
  if (!terminalConstructor) {
    terminalLoadCount++;
    // REASON: A plain require keeps the package unloaded until the first screen, and the executable's compiler can see
    // it. It cannot see a require from createRequire, so the package would be missing there.
    const mod = require("@xterm/headless") as { Terminal: TerminalConstructor };
    terminalConstructor = mod.Terminal;
  }
  return terminalConstructor;
}

export function getTerminalLoadCountForTests(): number {
  return terminalLoadCount;
}

export function getScreenRenderCountForTests(jobId: string): number {
  return jobs.get(jobId)?.screen?.renderCount ?? 0;
}

// Test-only: observe replay retention while screen remains unrequested.
export function getScreenReplayBytesForTests(jobId: string): number {
  return jobs.get(jobId)?.screen?.replayBytes() ?? 0;
}

// Test-only: lower replay cap so cap behavior is exercised without large fixtures.
export function setMaxScreenReplayBytesForTests(bytes: number): number {
  const previous = maxScreenReplayBytes;
  maxScreenReplayBytes = bytes;
  return previous;
}

// Test-only: expose the screen-ready budget so its margin over the client
// control timeout stays locked in.
export function getScreenTimeoutBudgetForTests(): { readyMs: number; controlMs: number } {
  return { readyMs: SCREEN_READY_TIMEOUT_MS, controlMs: CONTROL_TIMEOUT_MS };
}

export function setMaxRawStreamBytesForTests(bytes: number): number {
  const previous = maxRawStreamBytes;
  maxRawStreamBytes = bytes;
  return previous;
}

function createRawStream(): RawStreamBuffer {
  let chunks: Uint8Array[] = [];
  let bytes = 0;
  let base = 0;
  return {
    append(data: Uint8Array) {
      if (data.length === 0) return new Uint8Array(0);
      const source =
        data.length > maxRawStreamBytes
          ? data.subarray(data.length - maxRawStreamBytes)
          : data;
      // Dropped prefix bytes were never stored; include them in base so every
      // earlier cursor is detected as stale instead of silently seeing a tail.
      base += data.length - source.length;
      const copy = new Uint8Array(source);
      chunks.push(copy);
      bytes += copy.length;
      while (bytes > maxRawStreamBytes && chunks.length > 1) {
        const head = chunks.shift()!;
        bytes -= head.length;
        base += head.length;
      }
      return copy;
    },
    read(cursor: number) {
      const end = base + bytes;
      if (cursor !== end && (cursor < base || cursor > end)) {
        const all = chunks.map((chunk) => Buffer.from(chunk));
        return { cursor: end, data: Buffer.concat(all), reset: true };
      }
      let offset = cursor - base;
      const parts: Buffer[] = [];
      for (const chunk of chunks) {
        if (offset >= chunk.length) {
          offset -= chunk.length;
          continue;
        }
        parts.push(Buffer.from(chunk.subarray(offset)));
        offset = 0;
      }
      return { cursor: end, data: Buffer.concat(parts), reset: false };
    },
    snapshot() {
      return {
        cursor: base + bytes,
        data: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))),
      };
    },
    retainedTail(limit: number) {
      let start = 0;
      let total = bytes;
      while (total > limit && start < chunks.length - 1) {
        total -= chunks[start++]!.length;
      }
      if (total > limit) {
        const only = chunks[start]!;
        return [only.subarray(only.length - limit)];
      }
      return chunks.slice(start);
    },
    end() {
      return base + bytes;
    },
  };
}

// Test-only: lower the subscriber queue cap so slow-client resets are observable.
export function setMaxSubscriberQueueBytesForTests(bytes: number): number {
  const previous = maxSubscriberQueueBytes;
  maxSubscriberQueueBytes = bytes;
  return previous;
}

export function getStreamSubscriberCountForTests(jobId: string): number {
  const proc = jobs.get(jobId)?.proc;
  return proc ? (streamHubs.get(proc)?.count() ?? 0) : 0;
}

export function getSharedFrameStatsForTests() {
  return {
    sharedFrameEncodes,
    sharedFrameUses,
    fallbackFrameUses,
  };
}

export function resetSharedFrameStatsForTests() {
  sharedFrameEncodes = 0;
  sharedFrameUses = 0;
  fallbackFrameUses = 0;
}

function encodeFrame(frame: StreamFrame): string {
  return `${JSON.stringify({
    ok: true,
    cursor: frame.cursor,
    data: Buffer.from(frame.data).toString("base64"),
    reset: frame.reset,
  })}\n`;
}

function createStreamHub(raw: RawStreamBuffer): StreamHub {
  const subscribers = new Set<StreamSubscriber>();

  function remove(sub: StreamSubscriber) {
    sub.closed = true;
    subscribers.delete(sub);
    sub.queue.length = 0;
    sub.queuedBytes = 0;
  }

  function send(sub: StreamSubscriber) {
    if (sub.closed || sub.writing || sub.queue.length === 0) return;
    sub.writing = true;
    while (!sub.closed && sub.queue.length > 0) {
      const frame = sub.queue.shift()!;
      sub.queuedBytes -= frame.data.length;
      const payload = frame.payload ?? encodeFrame(frame);
      try {
        if (!sub.socket.write(payload)) {
          sub.socket.once("drain", () => {
            sub.writing = false;
            send(sub);
          });
          return;
        }
      } catch {
        remove(sub);
        return;
      }
    }
    sub.writing = false;
  }

  function enqueue(sub: StreamSubscriber, frame: StreamFrame): boolean {
    if (sub.closed) return false;
    const slow =
      frame.reset ||
      sub.queuedBytes + frame.data.length > maxSubscriberQueueBytes ||
      sub.socket.writableLength > maxSubscriberQueueBytes;
    let used = false;
    if (slow) {
      sub.queue.length = 0;
      sub.queuedBytes = 0;
      const snapshot = raw.snapshot();
      sub.cursor = snapshot.cursor;
      sub.queue.push({
        cursor: snapshot.cursor,
        data: snapshot.data,
        reset: true,
      });
      sub.queuedBytes = snapshot.data.length;
    } else {
      sub.cursor = frame.cursor;
      sub.queue.push(frame);
      sub.queuedBytes += frame.data.length;
      used = true;
    }
    send(sub);
    return used;
  }

  return {
    publish(data) {
      if (data.length === 0) return;
      const end = raw.end();
      const previousEnd = end - data.length;
      let shared: StreamFrame | undefined;
      for (const sub of subscribers) {
        if (sub.cursor === previousEnd) {
          if (!shared) {
            sharedFrameEncodes++;
            shared = {
              cursor: end,
              data,
              reset: false,
              payload: encodeFrame({ cursor: end, data, reset: false }),
            };
          }
          if (enqueue(sub, shared)) sharedFrameUses++;
          continue;
        }
        fallbackFrameUses++;
        enqueue(sub, raw.read(sub.cursor));
      }
    },
    subscribe(socket, cursor) {
      const sub: StreamSubscriber = {
        socket,
        cursor,
        queue: [],
        queuedBytes: 0,
        writing: false,
        closed: false,
      };
      subscribers.add(sub);
      fallbackFrameUses++;
      enqueue(sub, raw.read(cursor));
      return () => {
        if (!sub.closed) remove(sub);
      };
    },
    closeAll() {
      for (const sub of subscribers) {
        remove(sub);
        try {
          sub.socket.end();
        } catch {}
      }
    },
    count() {
      return subscribers.size;
    },
  };
}

// Test-only: reset terminal load counter so module-load counting can be asserted.
export function resetTerminalLoadCountForTests(): void {
  terminalLoadCount = 0;
  terminalConstructor = undefined;
}

export function setPtyJobPersistenceEnabled(enabled: boolean): boolean {
  const previous = persistJobs;
  persistJobs = enabled;
  if (enabled) memoryRecords = [];
  return previous;
}

export function setScreenIdleTtlMs(ms: number): number {
  const previous = screenIdleTtlMs;
  screenIdleTtlMs = ms;
  return previous;
}

// Opt-in instrumentation; disabled runs only pay one boolean check per site.
export function setPtyPerfStatsEnabled(enabled: boolean): boolean {
  const previous = perfStatsEnabled;
  perfStatsEnabled = enabled;
  return previous;
}

export function resetPtyPerfStats(): void {
  for (const key of Object.keys(perfStats) as Array<keyof PtyPerfStats>)
    perfStats[key] = 0;
}

export function getPtyPerfStats(): PtyPerfStats {
  return { ...perfStats };
}

function resolveStatePaths(): CachedStatePaths {
  const dir = useCodeCliDir();
  let cached = statePathsCache.get(dir);
  if (!cached) {
    cached = {
      stateDir: dir,
      jobsFile: join(dir, "pty-jobs.json"),
      jobsLock: join(dir, "pty-jobs.lock"),
      journalFile: join(dir, "pty-jobs.journal.ndjson"),
    };
    statePathsCache.set(dir, cached);
  }
  return cached;
}

function stateDir(): string {
  return resolveStatePaths().stateDir;
}

function ensureStateDir(): void {
  try {
    mkdirSync(stateDir(), { recursive: true });
  } catch {}
}

function jobsFile(): string {
  return resolveStatePaths().jobsFile;
}

function jobsLock(): string {
  return resolveStatePaths().jobsLock;
}

function journalFile(): string {
  return resolveStatePaths().journalFile;
}

export function getStateDirForTests(): string {
  return stateDir();
}

function readPersistedJobsSync(): PtyJobRecord[] {
  try {
    if (!existsSync(jobsFile())) return [];
    const raw = JSON.parse(readFileSync(jobsFile(), "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

// Journal writes are serialized by updatePersistedJobs; other callers of
// appendJournalEvents must hold their own lock.
export function appendJournalEvents(events: PtyJournalEvent[]): void {
  if (events.length === 0) return;
  ensureStateDir();
  const text = events.map((event) => `${JSON.stringify(event)}\n`).join("");
  appendFileSync(journalFile(), text);
}

function isJobRecord(value: unknown): value is PtyJobRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { jobId?: unknown }).jobId === "string"
  );
}

export function readJournalRecords(): PtyJobRecord[] {
  let raw: string;
  try {
    raw = readFileSync(journalFile(), "utf8");
  } catch {
    return [];
  }
  const records = new Map<string, PtyJobRecord>();
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const event = parsed as JournalLine;
    if (
      event.v !== 1 ||
      typeof event.at !== "number" ||
      typeof event.op !== "string"
    )
      continue;
    if (event.op === "upsert") {
      if (!isJobRecord(event.record)) continue;
      records.delete(event.record.jobId);
      records.set(event.record.jobId, event.record);
    } else if (event.op === "delete") {
      if (typeof event.jobId === "string") records.delete(event.jobId);
    } else if (event.op === "snapshot") {
      if (!Array.isArray(event.records)) continue;
      records.clear();
      for (const record of event.records) {
        if (isJobRecord(record)) records.set(record.jobId, record);
      }
    }
  }
  return [...records.values()];
}

export function compactJournal(records: PtyJobRecord[]): void {
  ensureStateDir();
  const event: PtyJournalEvent = {
    v: 1,
    at: Date.now(),
    op: "snapshot",
    records,
  };
  // The snapshot replaces every record, so a torn write would lose all jobs.
  writeFileAtomicSync(journalFile(), `${JSON.stringify(event)}\n`);
}

// Sorted entries make property order irrelevant; nested objects remain order-sensitive.
function normalizedRecordJson(record: PtyJobRecord): string {
  return JSON.stringify(
    Object.entries(record)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

export function journalEventsForUpdate(
  before: PtyJobRecord[],
  after: PtyJobRecord[],
  now?: number
): PtyJournalEvent[] {
  const at = now ?? Date.now();
  const beforeById = new Map(before.map((record) => [record.jobId, record]));
  const afterIds = new Set(after.map((record) => record.jobId));
  const events: PtyJournalEvent[] = [];
  for (const record of before) {
    if (!afterIds.has(record.jobId)) {
      events.push({ v: 1, at, op: "delete", jobId: record.jobId });
    }
  }
  for (const record of after) {
    const previous = beforeById.get(record.jobId);
    if (
      !previous ||
      normalizedRecordJson(previous) !== normalizedRecordJson(record)
    ) {
      events.push({ v: 1, at, op: "upsert", record });
    }
  }
  return events;
}

function journalExists(): boolean {
  try {
    return existsSync(journalFile());
  } catch {
    return false;
  }
}

// Once a journal exists it is authoritative, even if it replays to nothing.
export function readPersistedJobsForMigrationSync(): PtyJobRecord[] {
  if (journalExists()) return readJournalRecords();
  return readPersistedJobsSync();
}

export function migratePersistedJobsToJournalSync(): PtyJobRecord[] {
  const records = readPersistedJobsForMigrationSync();
  if (!journalExists()) {
    try {
      compactJournal(records);
    } catch {}
  }
  return records;
}

function journalSizeBytes(): number {
  try {
    return statSync(journalFile()).size;
  } catch {
    return 0;
  }
}

// Test-only: reset scheduling state and place the next update on a boundary.
export function setJournalUpdateCountForTests(count: number): number {
  const previous = journalUpdateCount;
  journalUpdateCount = count;
  journalCompactCooldown = 0;
  return previous;
}

// Test-only: lower the size threshold so compaction tests avoid large fixtures.
export function setJournalSnapshotBytesForTests(bytes: number): number {
  const previous = journalSnapshotBytes;
  journalSnapshotBytes = bytes;
  return previous;
}

// One lock covers the whole read-modify-write; separate locks would let
// concurrent registrations and exits overwrite each other's records.
async function updatePersistedJobs(
  update: (records: PtyJobRecord[]) => void
): Promise<PtyJobRecord[]> {
  const timing = perfStatsEnabled ? performance.now() : 0;
  if (perfStatsEnabled) perfStats.persistUpdates++;
  try {
    if (!persistJobs) {
      const records = [...memoryRecords];
      update(records);
      memoryRecords = records;
      return records;
    }
    let updated: PtyJobRecord[] | undefined;
    ensureStateDir();
    try {
      return await withLock(
        jobsLock(),
        () => {
          const before = migratePersistedJobsToJournalSync();
          const after = before.map((record) => ({ ...record }));
          update(after);
          updated = after;
          const events = journalEventsForUpdate(before, after);
          if (events.length > 0) appendJournalEvents(events);
          journalUpdateCount++;
          const dueByCount = journalUpdateCount % JOURNAL_SNAPSHOT_EVERY === 0;
          // A single oversized record can keep the snapshot over the threshold;
          // skip the size check on the update right after a compaction.
          let dueBySize = false;
          if (journalCompactCooldown > 0) {
            journalCompactCooldown--;
          } else {
            dueBySize = journalSizeBytes() > journalSnapshotBytes;
          }
          if (dueBySize || dueByCount) {
            compactJournal(after);
            journalCompactCooldown = 1;
            try {
              writeFileAtomicSync(jobsFile(), JSON.stringify(after));
            } catch {}
          }
          return after;
        },
        { staleMs: 60000 }
      );
    } catch {
      // State dir (or HOME) may be gone (e.g. temp dir cleaned up during tests);
      // persistence is best-effort and must never surface as an unhandled error.
      // A lock-release failure can happen after the callback already ran; reusing
      // its result avoids applying the update a second time.
      if (updated) return updated;
      try {
        const records = readPersistedJobsForMigrationSync();
        update(records);
        return records;
      } catch {
        return [];
      }
    }
  } finally {
    if (perfStatsEnabled) perfStats.persistMs += performance.now() - timing;
  }
}

function schedulePersistFlush(): void {
  if (flushTimer || pendingUpdates.length === 0) return;
  flushTimer = setTimeout(() => {
    void flushPersistedUpdates();
  }, PERSIST_FLUSH_MS);
}

function queuePersistedUpdate(update: PersistedUpdate): void {
  if (!persistJobs) {
    const records = [...memoryRecords];
    update(records);
    memoryRecords = records;
    return;
  }
  pendingUpdates.push(update);
  schedulePersistFlush();
}

// Serialized so concurrent forced flushes cannot interleave two lock holders.
export function flushPersistedUpdates(): Promise<void> {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  const run = flushChain.then(async () => {
    if (pendingUpdates.length === 0) return;
    if (perfStatsEnabled) perfStats.persistFlushes++;
    const updates = pendingUpdates;
    pendingUpdates = [];
    await updatePersistedJobs((records) => {
      for (const apply of updates) apply(records);
    });
  });
  flushChain = run.catch(() => {});
  return run;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Strip CLAUDE* vars: a spawned claude CLI would otherwise treat itself as a
// child session and skip saving its transcript.
function stripClaudeVars(
  env: Record<string, string | undefined>
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !/^CLAUDE/i.test(key)) clean[key] = value;
  }
  return clean;
}

export function cleanEnv(): Record<string, string> {
  return buildPtyEnv();
}

function buildPtyEnv(opts?: SpawnPtyOptions): Record<string, string> {
  const source = opts?.fast ? { ...process.env, ...opts.env } : process.env;
  const env = stripClaudeVars(source);
  env.TERM = "xterm-256color";
  return env;
}

function renderTerminalFrame(
  term: Terminal,
  full = false,
  pageStart?: number
): string {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  // A full frame reads scrollback (finished commands); live TUIs on the
  // alternate screen stay viewport-only because their buffer has no history.
  const wholePage = full && buffer.type === "normal";
  // A redrawing program begins a new page at its last full clear, so a full
  // frame starts there instead of concatenating stale frames kept in scrollback.
  // A pageStart past the buffer means a reset (RIS) rebuilt it; start over.
  const start = wholePage
    ? pageStart !== undefined && pageStart <= buffer.length
      ? pageStart
      : 0
    : buffer.viewportY;
  const end = wholePage ? buffer.length : buffer.viewportY + term.rows;
  for (let y = start; y < end; y++) {
    lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  // A clear without home leaves the rows above the cursor blank; drop them so
  // the redrawn page starts at the first line of real output.
  let firstLine = 0;
  if (wholePage && pageStart !== undefined) {
    while (firstLine < lines.length && lines[firstLine] === "") firstLine++;
  }
  return lines.slice(firstLine).join("\n");
}

// -lic loads the profile (PATH) and interactive aliases used by web-terminal commands.
// Fast mode trusts the caller with argv/env and skips that shell startup.
export function spawnPty(
  command: string,
  cwd: string,
  onData?: (data: Uint8Array) => void,
  opts?: SpawnPtyOptions
): PtyProc {
  const argv = opts?.fast ? opts.argv : ["bash", "-lic", command];
  if (!argv || argv.length === 0) {
    throw new Error("spawnPty: fast mode requires a non-empty argv");
  }
  let termCols = opts?.cols ?? 120;
  let termRows = opts?.rows ?? 40;
  const env = buildPtyEnv(opts);
  const batchOutput = opts?.batchOutput !== false;
  let term: Terminal | undefined;
  let replay: Uint8Array[] = [];
  let renderedScreenCache: string | undefined;
  let screenDirty = true;
  // Absolute buffer line where the current page begins (last full clear or
  // scrollback erase). A full frame starts here so a redrawing program does
  // not concatenate stale frames retained in scrollback.
  let pageStart: number | undefined;
  let pendingWrites = 0;
  let replayHead = 0;
  let replayBytes = 0;
  let disposeTimer: ReturnType<typeof setTimeout> | undefined;
  // Never reset: waiters compare against the total number of writes completed
  // by the time they registered. termGeneration discards callbacks belonging
  // to a disposed terminal so they cannot corrupt the live counter.
  let completedWrites = 0;
  let termGeneration = 0;
  interface WriteWaiter {
    target: number;
    wake: () => void;
  }
  const writeWaiters = new Set<WriteWaiter>();

  function wakeScreenWaiters(): void {
    for (const waiter of writeWaiters) {
      if (completedWrites >= waiter.target) waiter.wake();
    }
  }

  function writeToTerm(currentTerm: Terminal, data: Uint8Array): void {
    const generation = termGeneration;
    pendingWrites++;
    currentTerm.write(data, () => {
      if (generation !== termGeneration) return;
      pendingWrites--;
      completedWrites++;
      // Any parsed write makes the cached frame stale, even if newer writes
      // are still in flight.
      renderedScreenCache = undefined;
      screenDirty = true;
      wakeScreenWaiters();
    });
  }

  // Resolves once every write issued before the call has been parsed, so steady
  // output cannot keep a read waiting; a stalled parser falls back to the timeout.
  function waitForPendingWrites(timeoutMs: number): Promise<void> {
    if (pendingWrites === 0) return Promise.resolve();
    const target = completedWrites + pendingWrites;
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        writeWaiters.delete(waiter);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      const waiter: WriteWaiter = { target, wake: finish };
      writeWaiters.add(waiter);
    });
  }

  const raw = createRawStream();
  const hub = createStreamHub(raw);

  function disposeScreen(): void {
    if (disposeTimer !== undefined) {
      clearTimeout(disposeTimer);
      disposeTimer = undefined;
    }
    term?.dispose();
    term = undefined;
    termGeneration++;
    // Keep the newest retained output so the next ensure() rebuilds the last
    // frame instead of opening an empty terminal. The chunks are references into
    // the shared raw buffer, so this adds no copy; the cap stays explicit.
    replay = raw.retainedTail(maxScreenReplayBytes);
    replayHead = 0;
    replayBytes = replay.reduce((sum, chunk) => sum + chunk.length, 0);
    pendingWrites = 0;
    renderedScreenCache = undefined;
    screenDirty = true;
    // The rebuilt terminal replays the retained tail and re-detects its page.
    pageStart = undefined;
    // The buffered writes are gone; a waiting read must not burn its full budget.
    for (const waiter of writeWaiters) waiter.wake();
  }

  const screen: ScreenBuffer = {
    ensure() {
      // Every screen request restarts the idle window; an unref'd timer must
      // not keep a short-lived CLI process alive.
      if (disposeTimer !== undefined) clearTimeout(disposeTimer);
      disposeTimer = setTimeout(disposeScreen, screenIdleTtlMs);
      (disposeTimer as unknown as { unref?: () => void }).unref?.();
      if (!term) {
        const TerminalCtor = loadTerminalConstructor();
        // buffer.active is a proposed xterm API; pty-screen needs it to read the frame.
        term = new TerminalCtor({
          cols: termCols,
          rows: termRows,
          scrollback: SCREEN_SCROLLBACK,
          allowProposedApi: true,
        });
        // Treat a full clear (CSI 2J) or scrollback erase (CSI 3J) as the start
        // of a new page. 2J keeps scrollback (so baseY is stable); 3J drops it,
        // leaving the page at line 0. Returning false keeps xterm's clearing.
        const terminal = term;
        terminal.parser?.registerCsiHandler({ final: "J" }, (params) => {
          if (params[0] === 2) pageStart = terminal.buffer.active.baseY;
          else if (params[0] === 3) pageStart = 0;
          return false;
        });
        for (let i = replayHead; i < replay.length; i++) {
          writeToTerm(term, replay[i]!);
        }
        replay = [];
        replayHead = 0;
        replayBytes = 0;
        renderedScreenCache = undefined;
        screenDirty = pendingWrites === 0;
      }
      return term;
    },
    getRenderedScreen(full = false) {
      const currentTerm = this.ensure();
      // The whole page bypasses the viewport cache; it is only read on exit or
      // for a finished job, never on the live poll path.
      if (full) return renderTerminalFrame(currentTerm, true, pageStart);
      if (pendingWrites > 0) return renderedScreenCache ?? "";
      if (screenDirty || renderedScreenCache === undefined) {
        renderedScreenCache = renderTerminalFrame(currentTerm);
        screenDirty = false;
        this.renderCount++;
      }
      return renderedScreenCache ?? "";
    },
    async getRenderedScreenAsync(timeoutMs: number, full = false) {
      const currentTerm = this.ensure();
      await waitForPendingWrites(timeoutMs);
      if (full) return renderTerminalFrame(currentTerm, true, pageStart);
      if (pendingWrites === 0) return this.getRenderedScreen();
      // Newer writes are still parsing; prefer the last complete frame, or
      // render what has landed so far rather than returning "".
      if (renderedScreenCache) return renderedScreenCache;
      return renderTerminalFrame(currentTerm);
    },
    resize(cols: number, rows: number) {
      termCols = cols;
      termRows = rows;
      // Reflow invalidates absolute line indices and the cached viewport frame.
      pageStart = undefined;
      renderedScreenCache = undefined;
      screenDirty = true;
      if (term) {
        try {
          term.resize(cols, rows);
        } catch {
          // A resize failure must not corrupt the screen state.
        }
      }
    },
    materialized() {
      return term !== undefined;
    },
    replayBytes() {
      return replayBytes;
    },
    renderCount: 0,
    dispose: disposeScreen,
  };
  let pending: Uint8Array[] = [];
  let batchScheduled = false;

  function flushOutput(): void {
    batchScheduled = false;
    if (pending.length === 0) return;
    const chunks = pending;
    pending = [];
    const timing = perfStatsEnabled ? performance.now() : 0;
    if (perfStatsEnabled) {
      perfStats.outputFlushes++;
      perfStats.outputFlushBatches += chunks.length;
    }
    for (const chunk of chunks) onData?.(chunk);
    if (perfStatsEnabled) perfStats.outputFlushMs += performance.now() - timing;
  }

  const spawnOpts = {
    cwd,
    env,
    terminal: {
      cols: termCols,
      rows: termRows,
      data: (_terminal: unknown, data: Uint8Array) => {
        if (perfStatsEnabled) {
          perfStats.dataChunks++;
          perfStats.dataBytes += data.length;
        }
        hub.publish(raw.append(data));
        if (term) {
          writeToTerm(term, data);
        } else {
          replay.push(data);
          replayBytes += data.length;
          while (
            replayBytes > maxScreenReplayBytes &&
            replay.length - replayHead > 1
          ) {
            replayBytes -= replay[replayHead++]!.length;
          }
          if (replayHead > REPLAY_COMPACT_HEAD) {
            replay = replay.slice(replayHead);
            replayHead = 0;
          }
        }
        if (!onData) return;
        if (!batchOutput) {
          onData(data);
          return;
        }
        pending.push(data);
        if (batchScheduled) return;
        batchScheduled = true;
        // PTY chunks arrive one per I/O tick; a bare microtask would flush
        // each one. Gather the tick's chunks first, then flush in a microtask.
        setTimeout(() => queueMicrotask(flushOutput), 0);
      },
    },
  };
  const proc = (bunSpawnForTests ?? ((a: string[], o: any) => Bun.spawn(a, o)))(
    argv,
    spawnOpts
  ) as PtyProc;
  terminals.set(proc, screen);
  rawStreams.set(proc, raw);
  streamHubs.set(proc, hub);
  if (batchOutput) void proc.exited.then(flushOutput, flushOutput);
  return proc;
}

function closeControlSocket(control: ControlSocket | undefined): void {  if (!control) return;
  control.hub?.closeAll();
  try {
    control.server.close();
  } catch {}
  try {
    unlinkSync(control.path);
  } catch {}
}

function reply(socket: Socket, payload: unknown): void {
  socket.end(`${JSON.stringify(payload)}\n`);
}

/**
 * Terminate a PTY job's whole process group, escalating until it is really
 * gone. One SIGTERM is not enough: an interactive bash that has not exec'd yet
 * ignores it and hands that ignored disposition to the command it execs, so the
 * job can survive a stop that was reported as done. So SIGTERM, then SIGKILL
 * after a short grace period.
 *
 * The caller replies immediately instead of awaiting this: the host exits as
 * soon as the PTY dies, which would tear down the control socket mid-reply.
 * The escalation is still guaranteed, because the host process lives exactly
 * as long as the job does -- this work runs inside it.
 */
async function terminateJobGroup(proc: PtyProc | Bun.Subprocess): Promise<void> {
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, signal);
    } catch {
      try {
        process.kill(proc.pid, signal);
      } catch {
        // Already gone: the group and its leader both vanished.
      }
    }
  };
  // Track the exit through the subprocess promise, not the kernel pid. The pid
  // check covers a group that outlived its leader.
  let exited = false;
  void proc.exited.then(
    () => {
      exited = true;
    },
    () => {
      exited = true;
    }
  );
  const alive = () => !exited || isPidAlive(proc.pid);

  signalGroup("SIGTERM");
  for (let waited = 0; waited < STOP_TERM_GRACE_MS && alive(); waited += STOP_POLL_MS) {
    await Bun.sleep(STOP_POLL_MS);
  }
  if (alive()) signalGroup("SIGKILL");
}

async function startControlSocket(
  jobId: string,
  proc: PtyProc | Bun.Subprocess,
  screen?: ScreenBuffer
): Promise<ControlSocket | undefined> {
  if (!proc.terminal) return undefined;
  const dir = join(stateDir(), "pty-control");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {}
    const path = join(dir, `${jobId}.sock`);
    try {
      unlinkSync(path);
    } catch {}
    // REASON: The client ends its side after the request. Without allowHalfOpen the server's side closes too, and the
    // first screen reply is lost, because that reply waits for the terminal package to load.
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      socket.setEncoding("utf8");
      const parts: string[] = [];
      let inputLength = 0;
      let sawNewline = false;
      let handled = false;
      let replyPending = false;

      const handle = (input: string) => {
        if (handled) return;
        const newline = input.indexOf("\n");
        if (newline < 0) return;
        handled = true;
        let request: ControlRequest;
        try {
          request = JSON.parse(input.slice(0, newline));
        } catch {
          return reply(socket, { ok: false });
        }
        if (proc.exitCode !== null || !proc.terminal)
          return reply(socket, { ok: false });
        try {
          if (request.type === "screen") {
            // Await xterm readiness so the first read does not return an empty frame.
            // Use the shorter server budget so the reply beats the client timeout.
            replyPending = true;
            void getScreenAsync(jobId, SCREEN_READY_TIMEOUT_MS).then(
              (screen) => {
                if (!socket.destroyed && socket.writable) {
                  reply(socket, screen === null ? { ok: false } : { ok: true, screen });
                }
              },
              () => {
                if (!socket.destroyed && socket.writable) reply(socket, { ok: false });
              }
            );
            return;
          }
          if (request.type === "input") {
            const data = request.data;
            if (typeof data !== "string" || data.length > 65_536)
              return reply(socket, { ok: false });
            proc.terminal.write(data);
            return reply(socket, { ok: true });
          }
          if (request.type === "stream") {
            const cursor = request.cursor;
            if (!Number.isSafeInteger(cursor) || cursor < 0) {
              return reply(socket, { ok: false, reason: "invalid-cursor" });
            }
            const raw = rawStreams.get(proc);
            if (!raw)
              return reply(socket, { ok: false, reason: "unsupported" });
            const frame = raw.read(cursor);
            return reply(socket, {
              ok: true,
              cursor: frame.cursor,
              data: Buffer.from(frame.data).toString("base64"),
              reset: frame.reset,
            });
          }
          if (request.type === "subscribe") {
            const cursor = request.cursor;
            if (!Number.isSafeInteger(cursor) || cursor < 0) {
              return reply(socket, { ok: false, reason: "invalid-cursor" });
            }
            const hub = streamHubs.get(proc);
            if (!hub)
              return reply(socket, { ok: false, reason: "unsupported" });
            const unsubscribe = hub.subscribe(socket, cursor);
            socket.on("close", unsubscribe);
            return;
          }
          if (request.type === "resize") {
            const { cols, rows } = request;
            const valid =
              Number.isInteger(cols) &&
              Number.isInteger(rows) &&
              cols >= MIN_TERMINAL_DIM &&
              cols <= MAX_TERMINAL_DIM &&
              rows >= MIN_TERMINAL_DIM &&
              rows <= MAX_TERMINAL_DIM;
            if (!valid)
              return reply(socket, { ok: false, reason: "invalid-size" });
            const terminal = proc.terminal as
              { resize?: (c: number, r: number) => void } | undefined;
            if (typeof terminal?.resize !== "function") {
              return reply(socket, { ok: false, reason: "unsupported" });
            }
            try {
              // Resize the headless terminal before the PTY so its SIGWINCH-driven
              // redraw is parsed at the new width, not the stale grid.
              screen?.resize(cols, rows);
              terminal.resize(cols, rows);
              return reply(socket, { ok: true });
            } catch {
              return reply(socket, { ok: false, reason: "resize-failed" });
            }
          }
          if (request.type === "stop") {
            // The owner knows the real pid and can kill the whole group; the
            // caller may only have the journal's bash child pid.
            if (typeof process.kill !== "function" || proc.pid <= 0) {
              return reply(socket, { ok: false, reason: "kill-failed" });
            }
            // ok:true is a promise that the job died, so the kill escalates
            // instead of firing one signal. A single SIGTERM is not enough: if
            // it lands while the interactive bash is still starting, bash
            // ignores it, then execs the command with that ignored
            // disposition still in place -- the job would survive a stop
            // that reported success.
            void terminateJobGroup(proc);
            return reply(socket, { ok: true });
          }
          reply(socket, { ok: false, reason: "unsupported" });
        } catch {
          reply(socket, { ok: false });
        }
      };

      const flush = () => {
        const input = parts.join("");
        parts.length = 0;
        inputLength = 0;
        sawNewline = false;
        handle(input);
      };

      socket.on("data", (chunk) => {
        const text = chunk as string;
        if (inputLength + text.length > MAX_CONTROL_INPUT) {
          socket.destroy();
          return;
        }
        inputLength += text.length;
        parts.push(text);
        if (!sawNewline && text.includes("\n")) sawNewline = true;
        if (sawNewline) flush();
      });
      socket.on("end", () => {
        if (!handled && inputLength > 0) flush();
        // REASON: With allowHalfOpen nothing else closes this side, so a client that leaves would stay subscribed.
        if (!replyPending) socket.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    try {
      chmodSync(path, 0o600);
    } catch {}
    server.unref();
    return { server, path, hub: streamHubs.get(proc) };
  } catch {
    return undefined;
  }
}

export class ControlTransportError extends Error {
  constructor(
    readonly statusCode: 504 | 500,
    message: string
  ) {
    super(message);
    this.name = "ControlTransportError";
  }
}

function requestControlRaw<T extends { ok: boolean }>(
  controlPath: string,
  request: ControlRequest
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(controlPath);
    let settled = false;
    let replyText = "";
    const finish = (value: T | null, error?: ControlTransportError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(
      () =>
        finish(
          null,
          new ControlTransportError(504, "PTY control request timed out")
        ),
      CONTROL_TIMEOUT_MS
    );
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.end(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk) => {
      replyText += chunk;
      if (replyText.length > MAX_CONTROL_REPLY_BYTES) {
        finish(
          null,
          new ControlTransportError(500, "PTY control reply too large")
        );
      }
    });
    socket.on("end", () => {
      try {
        const parsed = JSON.parse(replyText) as T;
        finish(
          parsed && typeof parsed === "object" && typeof parsed.ok === "boolean"
            ? parsed
            : null
        );
      } catch {
        finish(
          null,
          new ControlTransportError(500, "invalid PTY control reply")
        );
      }
    });
    socket.on("error", () =>
      finish(null, new ControlTransportError(500, "PTY control socket error"))
    );
  });
}

async function requestControl<T extends { ok: boolean }>(
  controlPath: string,
  request: ControlRequest
): Promise<T | null> {
  const reply = await requestControlRaw<T>(controlPath, request);
  return reply?.ok ? reply : null;
}

export async function readJobScreen(
  controlPath: string
): Promise<string | null> {
  try {
    const result = await requestControl<{ ok: boolean; screen: string }>(
      controlPath,
      { type: "screen" }
    );
    return result?.screen ?? null;
  } catch {
    return null;
  }
}

export async function sendJobInput(
  controlPath: string,
  data: string
): Promise<boolean> {
  const result = await requestControl<{ ok: boolean }>(controlPath, {
    type: "input",
    data,
  });
  return result !== null;
}

export async function readJobStream(
  controlPath: string,
  cursor: number
): Promise<JobStreamResult> {
  try {
    const reply = await requestControlRaw<{
      ok: boolean;
      reason?: string;
      cursor?: number;
      data?: string;
      reset?: boolean;
    }>(controlPath, { type: "stream", cursor });
    if (
      !reply ||
      (!reply.ok && (!reply.reason || reply.reason === "unsupported"))
    ) {
      return { kind: "unsupported" };
    }
    if (!reply.ok) {
      if (reply.reason === "invalid-cursor") {
        return {
          kind: "error",
          message: "invalid PTY stream cursor",
          statusCode: 400,
        };
      }
      return {
        kind: "error",
        message: "PTY stream request failed",
        statusCode: 500,
      };
    }
    if (!Number.isSafeInteger(reply.cursor) || typeof reply.data !== "string") {
      return {
        kind: "error",
        message: "invalid PTY stream reply",
        statusCode: 500,
      };
    }
    return {
      kind: "frame",
      cursor: reply.cursor!,
      data: Buffer.from(reply.data, "base64"),
      reset: reply.reset === true,
    };
  } catch (e) {
    return {
      kind: "error",
      message: e instanceof ControlTransportError ? e.message : String(e),
      statusCode: e instanceof ControlTransportError ? e.statusCode : 500,
    };
  }
}

export function subscribeJobStream(
  controlPath: string,
  cursor: number,
  onEvent: (event: JobStreamEvent) => void
): JobStreamSubscription {
  const socket = createConnection(controlPath);
  let closed = false;
  let finished = false;
  let buffer = "";
  const emit = (event: JobStreamEvent) => {
    if (closed) return;
    // A throwing consumer must not escape into a socket event handler and kill the CLI.
    try {
      onEvent(event);
    } catch {
      finished = true;
      try {
        socket.destroy();
      } catch {}
    }
  };
  const fail = (message: string, statusCode: number) => {
    if (finished) return;
    finished = true;
    emit({ kind: "error", message, statusCode });
    try {
      socket.destroy();
    } catch {}
  };

  const timer = setTimeout(
    () => fail("PTY stream subscription timed out", 504),
    CONTROL_TIMEOUT_MS
  );
  socket.setEncoding("utf8");
  socket.on("connect", () => {
    clearTimeout(timer);
    socket.write(`${JSON.stringify({ type: "subscribe", cursor })}\n`);
  });
  socket.on("data", (chunk) => {
    buffer += chunk as string;
    if (buffer.length > MAX_CONTROL_REPLY_BYTES) {
      fail("PTY stream frame too large", 500);
      return;
    }
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line) {
        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          fail("invalid PTY stream frame", 500);
          return;
        }
        if (parsed?.ok === false) {
          finished = true;
          if (!parsed.reason || parsed.reason === "unsupported")
            emit({ kind: "unsupported" });
          else if (parsed.reason === "invalid-cursor") {
            emit({
              kind: "error",
              message: "invalid PTY stream cursor",
              statusCode: 400,
            });
          } else
            emit({
              kind: "error",
              message: "PTY stream subscription failed",
              statusCode: 500,
            });
          try {
            socket.destroy();
          } catch {}
          return;
        }
        if (
          parsed?.ok !== true ||
          !Number.isSafeInteger(parsed.cursor) ||
          parsed.cursor < 0 ||
          typeof parsed.data !== "string" ||
          typeof parsed.reset !== "boolean"
        ) {
          fail("invalid PTY stream frame", 500);
          return;
        }
        emit({
          kind: "frame",
          frame: {
            cursor: parsed.cursor,
            data: Buffer.from(parsed.data, "base64"),
            reset: parsed.reset,
          },
        });
      }
      newline = buffer.indexOf("\n");
    }
  });
  socket.on("error", () => fail("PTY control socket error", 500));
  socket.on("close", () => {
    clearTimeout(timer);
    if (!closed && !finished) emit({ kind: "close" });
  });

  return {
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {}
    },
  };
}

export async function resizeJobTerminal(
  controlPath: string,
  cols: number,
  rows: number
): Promise<JobResizeResult> {
  const valid =
    Number.isInteger(cols) &&
    Number.isInteger(rows) &&
    cols >= MIN_TERMINAL_DIM &&
    cols <= MAX_TERMINAL_DIM &&
    rows >= MIN_TERMINAL_DIM &&
    rows <= MAX_TERMINAL_DIM;
  if (!valid)
    return { ok: false, statusCode: 400, message: "invalid terminal size" };
  try {
    const reply = await requestControlRaw<{ ok: boolean; reason?: string }>(
      controlPath,
      { type: "resize", cols, rows }
    );
    if (reply?.ok) return { ok: true, statusCode: 200 };
    if (reply?.reason === "unsupported") {
      return {
        ok: false,
        statusCode: 501,
        message: "runtime cannot resize this PTY",
      };
    }
    return { ok: false, statusCode: 500, message: "PTY resize failed" };
  } catch (e) {
    return {
      ok: false,
      message: e instanceof ControlTransportError ? e.message : String(e),
      statusCode: e instanceof ControlTransportError ? e.statusCode : 500,
    };
  }
}

export async function registerJob(
  proc: PtyProc | Bun.Subprocess,
  log?: string,
  meta?: {
    cwd?: string;
    command?: string;
    background?: boolean;
    spawnMode?: "fast" | "shell";
    // "session" / "session-resume": agent jobs kept alive for the whole session.
    kind?: string;
    // Materialize the xterm buffer now so a command that exits before the
    // first screen poll still has a frame for captureFinalScreen to retain.
    watchScreen?: boolean;
    // "cli" = detached pty-host owns the PTY; "server" = in-process spawnPty.
    owner?: "cli" | "server";
  }
): Promise<string> {
  const jobId = `pty-${++jobSeq}-${proc.pid}`;
  const screen = terminals.get(proc);
  const control = await startControlSocket(jobId, proc, screen);
  const record: PtyJobRecord = {
    jobId,
    pid: proc.pid,
    log,
    cwd: meta?.cwd,
    command: meta?.command,
    startedAt: Date.now(),
    background: meta?.background,
    spawnMode: meta?.spawnMode,
    kind: meta?.kind,
    controlPath: control?.path,
    owner: meta?.owner,
  };
  queuePersistedUpdate((records) => {
    records.push(record);
  });
  // Detached CLI jobs exit before the batched 50 ms timer can fire.
  if (meta?.background) await flushPersistedUpdates();
  jobs.set(jobId, { proc, log, control, screen, kind: meta?.kind });
  // Do this before attaching the exit handler: ensure() runs synchronously, so
  // the buffer exists even if the process has already exited.
  if (meta?.watchScreen && screen) {
    try {
      screen.ensure();
    } catch {
      // A missing screen must not fail job registration.
    }
  }
  const finish = (code: number | null) => {
    closeControlSocket(control);
    // Keep the job in the registry while the final frame is captured. Its
    // exitCode is already set, so a poll during this window replies live=false
    // with the frame instead of racing a 404.
    const finalize = async () => {
      if (screen) {
        try {
          await captureFinalScreen(jobId, screen);
        } finally {
          screen.dispose();
        }
      }
      if (jobs.get(jobId)?.screen === screen) jobs.delete(jobId);
      void markPersistedJobExited(jobId, code);
    };
    finalizedJobs.set(jobId, finalize());
    void finalizedJobs.get(jobId)!.finally(() => finalizedJobs.delete(jobId));
  };
  proc.exited.then(
    (code) => finish(code ?? null),
    () => finish(null)
  );
  evictStaleJobs();
  return jobId;
}

async function markPersistedJobExited(
  jobId: string,
  exitCode: number | null
): Promise<void> {
  queuePersistedUpdate((records) => {
    const rec = records.find((r) => r.jobId === jobId);
    if (!rec) return;
    rec.finishedAt = Date.now();
    rec.exitCode = exitCode;
  });
  // A process exit is a durability boundary, but exits that resolve in the
  // same tick share one flush so we do not take one lock per process.
  if (!exitFlushPromise) {
    exitFlushPromise = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        void flushPersistedUpdates()
          .catch(() => {})
          .finally(() => {
            exitFlushPromise = null;
            resolve();
          });
      });
    });
  }
  await exitFlushPromise;
  // A later exit can queue its update after the shared flush captured its
  // batch; land that batch now instead of leaving it to the timer.
  if (pendingUpdates.length > 0) await flushPersistedUpdates();
}

function pruneExpiredJobs(
  records: PtyJobRecord[],
  isAlive: (record: PtyJobRecord) => boolean
): PtyJobRecord[] {
  const now = Date.now();
  return records.filter((r) => {
    if (isAlive(r)) return true;
    const finished = r.finishedAt ?? r.startedAt;
    if (now - finished <= JOB_RETENTION_MS) return true;
    // The record is gone for good; its final-frame sidecar goes with it.
    if (r.log) removeFinalScreenSidecar(r.log);
    return false;
  });
}

// Snapshot the exit frame for a job somebody was reading. An unwatched job
// has no xterm buffer to read, so this never materializes one.
async function captureFinalScreen(jobId: string, screen: ScreenBuffer): Promise<void> {
  if (!screen.materialized()) return;
  try {
    rememberFinalScreen(
      jobId,
      await screen.getRenderedScreenAsync(SCREEN_READY_TIMEOUT_MS, true)
    );
  } catch {
    // The idle timer can dispose the screen while we wait; only a buffer that
    // still exists has a frame to fall back to.
    if (!screen.materialized()) return;
    try {
      rememberFinalScreen(jobId, screen.getRenderedScreen(true));
    } catch {}
  }
}

function rememberFinalScreen(jobId: string, screen: string): void {
  const now = Date.now();
  finalScreens.delete(jobId);
  finalScreens.set(jobId, { screen, at: now });
  for (const [id, entry] of finalScreens) {
    if (now - entry.at > FINAL_SCREEN_TTL_MS) finalScreens.delete(id);
  }
  while (finalScreens.size > MAX_FINAL_SCREENS) {
    const oldest = finalScreens.keys().next().value;
    if (oldest === undefined) break;
    finalScreens.delete(oldest);
  }
}

// Frame of a job that has already left the live registry, or null once the
// retention window has passed.
export function getFinalScreen(jobId: string): string | null {
  const entry = finalScreens.get(jobId);
  if (!entry) return null;
  if (Date.now() - entry.at > FINAL_SCREEN_TTL_MS) {
    finalScreens.delete(jobId);
    return null;
  }
  return entry.screen;
}

// Test-only: isolate retained final frames between test cases.
export function clearFinalScreensForTests(): void {
  finalScreens.clear();
}

export function getJob(jobId: string): PtyJob | undefined {
  return jobs.get(jobId);
}

export function getScreen(jobId: string): string | null {
  const screen = jobs.get(jobId)?.screen;
  if (!screen) return null;
  return screen.getRenderedScreen();
}

// Async counterpart: waits (bounded) for in-flight xterm writes so a read right
// after first use returns the rendered frame instead of an empty one.
// Defaults to the local control timeout; the control-socket handler passes
// SCREEN_READY_TIMEOUT_MS so its reply beats the client transport timeout.
export async function getScreenAsync(
  jobId: string,
  timeoutMs = CONTROL_TIMEOUT_MS,
  opts?: { full?: boolean },
): Promise<string | null> {
  const screen = jobs.get(jobId)?.screen;
  if (!screen) return null;
  return screen.getRenderedScreenAsync(timeoutMs, opts?.full === true);
}

// Session jobs run an agent for the life of the session, so they must not count
// against MAX_LIVE_JOBS — otherwise every long-lived session starves new jobs.
export function liveJobCount(): number {
  let live = 0;
  for (const job of jobs.values()) {
    if (job.proc.exitCode === null && !job.kind?.startsWith("session")) live++;
  }
  return live;
}

// Cross-process counterpart of liveJobCount: a web server owns no jobs after
// the pty-host migration, so the limit must be read from the persisted journal.
export async function countLiveJobs(
  listJobsFn: typeof listJobs = listJobs
): Promise<number> {
  const records = await listJobsFn();
  return records.filter((r) => r.live && !r.kind?.startsWith("session")).length;
}

// Resolves once the job's exit finalize has completed (already resolved for a
// job whose finalize is done or that never registered). Bounded so a stuck
// capture can never keep a detached host alive forever.
export function whenJobFinalized(
  jobId: string,
  timeoutMs = CONTROL_TIMEOUT_MS
): Promise<void> {
  const pending = finalizedJobs.get(jobId);
  if (!pending) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    void pending.catch(() => {}).finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function evictStaleJobs(max = 50): void {
  if (jobs.size <= max) return;
  for (const [id, job] of jobs) {
    if (job.proc.exitCode !== null) {
      jobs.delete(id);
      closeControlSocket(job.control);
    }
    if (jobs.size <= max) break;
  }
}

export async function listJobs(): Promise<
  Array<PtyJobRecord & { live: boolean; status: string; reachable: boolean }>
> {
  const timing = perfStatsEnabled ? performance.now() : 0;
  if (perfStatsEnabled) perfStats.listJobsCalls++;
  try {
    await flushPersistedUpdates();
    // Local jobs already know their state; only persisted-only records need a probe.
    const liveness = new Map<string, boolean>();
    const isAlive = (record: PtyJobRecord): boolean => {
      let live = liveness.get(record.jobId);
      if (live === undefined) {
        const local = jobs.get(record.jobId);
        live = local ? local.proc.exitCode === null : isPidAlive(record.pid);
        liveness.set(record.jobId, live);
      }
      return live;
    };
    const records = await updatePersistedJobs((items) => {
      const kept = pruneExpiredJobs(items, isAlive);
      items.splice(0, items.length, ...kept);
    });
    return records.map((r) => {
      const live = isAlive(r);
      return {
        ...r,
        live,
        status: live ? "running" : "exited",
        reachable:
          r.finishedAt === undefined &&
          r.controlPath !== undefined &&
          existsSync(r.controlPath),
      };
    });
  } finally {
    if (perfStatsEnabled) perfStats.listJobsMs += performance.now() - timing;
  }
}

// Interactive control requests can reuse the owning process's in-memory socket
// instead of re-reading every persisted job (lock + rewrite + liveness checks).
export async function getControlTarget(
  jobId: string,
  listJobsFn: typeof listJobs = listJobs
): Promise<ControlTarget | undefined> {
  const local = jobs.get(jobId);
  if (local?.control?.path) {
    if (perfStatsEnabled) perfStats.controlFastHits++;
    return {
      pid: local.proc.pid,
      controlPath: local.control.path,
      reachable: local.proc.exitCode === null,
      logPath: local.log,
    };
  }
  if (perfStatsEnabled) perfStats.controlFallbacks++;
  const record = (await listJobsFn()).find((job) => job.jobId === jobId);
  if (!record?.controlPath) return undefined;
  return {
    pid: record.pid,
    controlPath: record.controlPath,
    reachable: record.reachable,
    logPath: record.log,
  };
}

export async function stopJob(
  jobId: string,
  deps?: StopJobDeps
): Promise<StopJobResult> {
  const listJobsImpl = deps?.listJobs ?? listJobs;
  const kill = deps?.kill ?? ((pid, signal) => process.kill(pid, signal));
  const sleep =
    deps?.sleep ??
    (async (ms) => {
      await Bun.sleep(ms);
    });
  const localProc = deps?.localProc ?? (() => jobs.get(jobId)?.proc);

  const local = localProc();
  if (local) {
    if (local.exitCode !== null) {
      return {
        ok: false,
        reason: "exited",
        message: `Job ${jobId} is already exited.`,
      };
    }
    try {
      try {
        kill(local.pid, "SIGCONT");
      } catch {
        /* ignore */
      }
      kill(local.pid, "SIGTERM");
      const exited = await Promise.race([
        local.exited.then(() => true),
        (async () => {
          await sleep(500);
          return false;
        })(),
      ]);
      if (exited) return { ok: true, jobId, pid: local.pid };
      try {
        kill(local.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
      return { ok: true, jobId, pid: local.pid };
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return {
        ok: false,
        reason: "error",
        message: `Could not stop ${jobId} (pid ${local.pid}): ${detail}`,
      };
    }
  }

  const all = await listJobsImpl();
  const job = all.find((item) => item.jobId === jobId);
  if (!job)
    return { ok: false, reason: "not-found", message: `Unknown job: ${jobId}` };
  if (!job.live)
    return {
      ok: false,
      reason: "exited",
      message: `Job ${jobId} is already exited.`,
    };

  // A live owner can terminate its own process group and journal the exit
  // code; the recorded pid is only the bash child, which can leave orphans.
  const socketExists = deps?.exists ?? existsSync;
  if (job.controlPath && socketExists(job.controlPath)) {
    const stopped = await (deps?.stopViaControl ?? stopJobViaControl)(job.controlPath);
    if (stopped?.ok) return { ok: true, jobId, pid: job.pid };
    // kill-failed falls through to the pid path; null (unreachable) does too.
  }

  try {
    // Wake a SIGSTOP'd process so the terminate signal is actually delivered.
    try {
      kill(job.pid, "SIGCONT");
    } catch {
      /* ignore */
    }
    kill(job.pid, "SIGTERM");
    for (let i = 0; i < 10; i++) {
      try {
        kill(job.pid, 0);
      } catch {
        return { ok: true, jobId, pid: job.pid };
      }
      await sleep(50);
    }
    try {
      kill(job.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      reason: "error",
      message: `Could not stop ${jobId} (pid ${job.pid}): ${detail}`,
    };
  }
  return { ok: true, jobId, pid: job.pid };
}

// Preferred stop path for a job owned by another process: ask the owner to
// terminate its process group, so the exit code lands in the journal and a
// SIGSTOP'd job is reached. Returns null when no owner is reachable, letting
// the caller fall back to the pid-kill path in stopJob.
export async function stopJobViaControl(
  controlPath: string
): Promise<{ ok: true } | { ok: false; reason: "kill-failed" } | null> {
  try {
    const reply = await requestControlRaw<{ ok: boolean; reason?: string }>(
      controlPath,
      { type: "stop" }
    );
    if (!reply) return null;
    if (reply.ok) return { ok: true };
    return { ok: false, reason: "kill-failed" };
  } catch {
    return null;
  }
}

// Counter suffix keeps two logs created in the same millisecond distinct.
export function backgroundLogPath(): string {
  return `${tmpdir()}/use-code-cli-exec-${Date.now()}-${++logSeq}.log`;
}
