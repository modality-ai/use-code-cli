import type { ITerminalInitOnlyOptions, ITerminalOptions, Terminal } from "@xterm/headless";
import { createRequire } from "node:module";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { withLock } from "./file-lock";

// Live PTY jobs: jobId -> { proc, log? }. Both foreground (streamed) and
// background (logged) jobs register here so the browser can send keystrokes
// via /my/api/pty/input. Exited jobs are evicted automatically.

export type PtyProc = Bun.Subprocess & { terminal: NonNullable<Bun.Subprocess["terminal"]> };

interface ControlSocket {
  server: Server;
  path: string;
}

// The xterm frame is only needed by pty-screen. Keeping a lazy handle avoids
// parsing every PTY chunk for jobs nobody inspects.
interface ScreenBuffer {
  ensure(): Terminal;
  getRenderedScreen(): string;
  replayBytes(): number;
  renderCount: number;
  dispose(): void;
}

interface PtyJob {
  proc: Bun.Subprocess;
  log?: string;
  control?: ControlSocket;
  screen?: ScreenBuffer;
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
  controlPath?: string;
}

const jobs = new Map<string, PtyJob>();
const terminals = new WeakMap<object, ScreenBuffer>();

type TerminalConstructor = new (options: ITerminalOptions & ITerminalInitOnlyOptions) => Terminal;

let terminalConstructor: TerminalConstructor | undefined;
let terminalLoadCount = 0;
let terminalConstructorOverride: TerminalConstructor | undefined;
let bunSpawnForTests: ((argv: string[], options: any) => any) | undefined;

export function setTerminalConstructorForTests(ctor: TerminalConstructor | undefined): void {
  terminalConstructorOverride = ctor;
}

export function setBunSpawnForTests(fn: ((argv: string[], options: any) => any) | undefined): void {
  bunSpawnForTests = fn;
}

function loadTerminalConstructor(): TerminalConstructor {
  if (terminalConstructorOverride) return terminalConstructorOverride;
  if (!terminalConstructor) {
    terminalLoadCount++;
    const require = createRequire(import.meta.url);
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

// Test-only: reset terminal load counter so module-load counting can be asserted.
export function resetTerminalLoadCountForTests(): void {
  terminalLoadCount = 0;
  terminalConstructor = undefined;
}
// Bound the replay retained for a job whose screen is never requested.
const DEFAULT_MAX_SCREEN_REPLAY_BYTES = 1 * 1024 * 1024;
let maxScreenReplayBytes = DEFAULT_MAX_SCREEN_REPLAY_BYTES;
const REPLAY_COMPACT_HEAD = 1024;
const SCREEN_IDLE_TTL_MS = 30_000;
let jobSeq = 0;

// Test-only bypass for unit tests that exercise the in-memory registry.
// Production keeps filesystem persistence enabled; callers that disable it
// must restore the previous value when the test finishes.
let persistJobs = true;
let memoryRecords: PtyJobRecord[] = [];

export function setPtyJobPersistenceEnabled(enabled: boolean): boolean {
  const previous = persistJobs;
  persistJobs = enabled;
  if (enabled) memoryRecords = [];
  return previous;
}

// Test-only: shorten the idle window so screen disposal is quick to assert.
let screenIdleTtlMs = SCREEN_IDLE_TTL_MS;

export function setScreenIdleTtlMs(ms: number): number {
  const previous = screenIdleTtlMs;
  screenIdleTtlMs = ms;
  return previous;
}

export interface PtyPerfStats {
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

// Opt-in instrumentation; disabled runs only pay one boolean check per site.
export function setPtyPerfStatsEnabled(enabled: boolean): boolean {
  const previous = perfStatsEnabled;
  perfStatsEnabled = enabled;
  return previous;
}

export function resetPtyPerfStats(): void {
  for (const key of Object.keys(perfStats) as Array<keyof PtyPerfStats>) perfStats[key] = 0;
}

export function getPtyPerfStats(): PtyPerfStats {
  return { ...perfStats };
}

type CachedStatePaths = {
  stateDir: string;
  jobsFile: string;
  jobsLock: string;
  journalFile: string;
};

const statePathsCache = new Map<string, CachedStatePaths>();

function resolveStatePaths(): CachedStatePaths {
  const home = process.env.HOME || homedir();
  let cached = statePathsCache.get(home);
  if (!cached) {
    const dir = join(home, ".use-code-cli");
    cached = {
      stateDir: dir,
      jobsFile: join(dir, "pty-jobs.json"),
      jobsLock: join(dir, "pty-jobs.lock"),
      journalFile: join(dir, "pty-jobs.journal.ndjson"),
    };
    statePathsCache.set(home, cached);
  }
  return cached;
}

function stateDir(): string {
  return resolveStatePaths().stateDir;
}

function ensureStateDir(): void {
  try { mkdirSync(stateDir(), { recursive: true }); } catch {}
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

export type PtyJournalEvent =
  | { v: 1; at: number; op: "upsert"; record: PtyJobRecord }
  | { v: 1; at: number; op: "delete"; jobId: string }
  | { v: 1; at: number; op: "snapshot"; records: PtyJobRecord[] };

// Journal writes are serialized by updatePersistedJobs; other callers of
// appendJournalEvents must hold their own lock.
export function appendJournalEvents(events: PtyJournalEvent[]): void {
  if (events.length === 0) return;
  ensureStateDir();
  const text = events.map((event) => `${JSON.stringify(event)}\n`).join("");
  appendFileSync(journalFile(), text);
}

type JournalLine = {
  v?: unknown;
  at?: unknown;
  op?: unknown;
  record?: unknown;
  jobId?: unknown;
  records?: unknown;
};

function isJobRecord(value: unknown): value is PtyJobRecord {
  return typeof value === "object" && value !== null && typeof (value as { jobId?: unknown }).jobId === "string";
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
    try { parsed = JSON.parse(line); } catch { continue; }
    if (typeof parsed !== "object" || parsed === null) continue;
    const event = parsed as JournalLine;
    if (event.v !== 1 || typeof event.at !== "number" || typeof event.op !== "string") continue;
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
  const path = journalFile();
  const temp = `${path}.tmp`;
  const event: PtyJournalEvent = { v: 1, at: Date.now(), op: "snapshot", records };
  try {
    writeFileSync(temp, `${JSON.stringify(event)}\n`);
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

// Sorted entries make property order irrelevant; nested objects remain order-sensitive.
function normalizedRecordJson(record: PtyJobRecord): string {
  return JSON.stringify(
    Object.entries(record)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function journalEventsForUpdate(
  before: PtyJobRecord[],
  after: PtyJobRecord[],
  now?: number,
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
    if (!previous || normalizedRecordJson(previous) !== normalizedRecordJson(record)) {
      events.push({ v: 1, at, op: "upsert", record });
    }
  }
  return events;
}

function journalExists(): boolean {
  try { return existsSync(journalFile()); } catch { return false; }
}

// Once a journal exists it is authoritative, even if it replays to nothing.
export function readPersistedJobsForMigrationSync(): PtyJobRecord[] {
  if (journalExists()) return readJournalRecords();
  return readPersistedJobsSync();
}

export function migratePersistedJobsToJournalSync(): PtyJobRecord[] {
  const records = readPersistedJobsForMigrationSync();
  if (!journalExists()) {
    try { compactJournal(records); } catch {}
  }
  return records;
}

const JOURNAL_SNAPSHOT_EVERY = 100;
const DEFAULT_JOURNAL_SNAPSHOT_BYTES = 256 * 1024;
let journalSnapshotBytes = DEFAULT_JOURNAL_SNAPSHOT_BYTES;
let journalUpdateCount = 0;
let journalCompactCooldown = 0;

function journalSizeBytes(): number {
  try { return statSync(journalFile()).size; } catch { return 0; }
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
async function updatePersistedJobs(update: (records: PtyJobRecord[]) => void): Promise<PtyJobRecord[]> {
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
      return await withLock(jobsLock(), () => {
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
          try { writeFileSync(jobsFile(), JSON.stringify(after)); } catch {}
        }
        return after;
      }, { staleMs: 60000 });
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

// Registrations and exits often arrive in bursts. Coalesce their state updates
// into one locked read-modify-write instead of one disk write per event.
const PERSIST_FLUSH_MS = 50;
type PersistedUpdate = (records: PtyJobRecord[]) => void;
let pendingUpdates: PersistedUpdate[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushChain: Promise<void> = Promise.resolve();

function schedulePersistFlush(): void {
  if (flushTimer || pendingUpdates.length === 0) return;
  flushTimer = setTimeout(() => { void flushPersistedUpdates(); }, PERSIST_FLUSH_MS);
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
  if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined; }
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
  try { process.kill(pid, 0); return true; } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Strip CLAUDE* vars: a spawned claude CLI would otherwise treat itself as a
// child session and skip saving its transcript.
function stripClaudeVars(env: Record<string, string | undefined>): Record<string, string> {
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
  const source = opts?.fast
    ? { ...process.env, ...opts.env }
    : process.env;
  const env = stripClaudeVars(source);
  env.TERM = "xterm-256color";
  return env;
}

export interface SpawnPtyOptions {
  fast?: boolean;
  argv?: string[];
  env?: Record<string, string>;
  batchOutput?: boolean;
  cols?: number;
  rows?: number;
}

// -lic loads the profile (PATH) and interactive aliases used by web-terminal commands.
// Fast mode trusts the caller with argv/env and skips that shell startup.
export function spawnPty(command: string, cwd: string, onData?: (data: Uint8Array) => void, opts?: SpawnPtyOptions): PtyProc {
  const argv = opts?.fast ? opts.argv : ["bash", "-lic", command];
  if (!argv || argv.length === 0) {
    throw new Error("spawnPty: fast mode requires a non-empty argv");
  }
  const cols = opts?.cols ?? 120;
  const rows = opts?.rows ?? 40;
  const env = buildPtyEnv(opts);
  const batchOutput = opts?.batchOutput !== false;
  let term: Terminal | undefined;
  let replay: Uint8Array[] = [];
  let renderedScreenCache: string | undefined;
  let screenDirty = true;
  let pendingWrites = 0;
  let replayHead = 0;
  let replayBytes = 0;
  let disposeTimer: ReturnType<typeof setTimeout> | undefined;

  function disposeScreen(): void {
    if (disposeTimer !== undefined) {
      clearTimeout(disposeTimer);
      disposeTimer = undefined;
    }
    term?.dispose();
    term = undefined;
    replay = [];
    replayHead = 0;
    replayBytes = 0;
    pendingWrites = 0;
    renderedScreenCache = undefined;
    screenDirty = true;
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
          cols,
          rows,
          scrollback: 0,
          allowProposedApi: true,
        });
        for (let i = replayHead; i < replay.length; i++) {
          pendingWrites++;
          term.write(replay[i]!, () => {
            pendingWrites--;
            if (pendingWrites === 0) {
              renderedScreenCache = undefined;
              screenDirty = true;
            }
          });
        }
        replay = [];
        replayHead = 0;
        replayBytes = 0;
        renderedScreenCache = undefined;
        screenDirty = pendingWrites === 0;
      }
      return term;
    },
    getRenderedScreen() {
      const currentTerm = this.ensure();
      if (pendingWrites > 0) return renderedScreenCache ?? "";
      if (screenDirty || renderedScreenCache === undefined) {
        const buffer = currentTerm.buffer.active;
        const lines: string[] = [];
        for (let y = 0; y < currentTerm.rows; y++) {
          lines.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? "");
        }
        while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
        renderedScreenCache = lines.join("\n");
        screenDirty = false;
        this.renderCount++;
      }
      return renderedScreenCache ?? "";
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
      cols,
      rows,
      data: (_terminal: unknown, data: Uint8Array) => {
        if (perfStatsEnabled) {
          perfStats.dataChunks++;
          perfStats.dataBytes += data.length;
        }
        if (term) {
          pendingWrites++;
          term.write(data, () => {
            pendingWrites--;
            if (pendingWrites === 0) {
              renderedScreenCache = undefined;
              screenDirty = true;
            }
          });
        } else {
          replay.push(data);
          replayBytes += data.length;
          while (replayBytes > maxScreenReplayBytes && replay.length - replayHead > 1) {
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
  const proc = (bunSpawnForTests ?? ((a: string[], o: any) => Bun.spawn(a, o)))(argv, spawnOpts) as PtyProc;
  terminals.set(proc, screen);
  if (batchOutput) void proc.exited.then(flushOutput, flushOutput);
  return proc;
}

function closeControlSocket(control: ControlSocket | undefined): void {
  if (!control) return;
  try { control.server.close(); } catch {}
  try { unlinkSync(control.path); } catch {}
}

// A persisted job record cannot carry a subprocess handle across CLI processes.
// This socket lets a later process read the screen or deliver keystrokes to the
// owning process. Legacy `y\r` approval is still accepted for older clients.
type ControlRequest =
  | { type: "approve" }
  | { type: "screen" }
  | { type: "input"; data: string };

const CONTROL_TIMEOUT_MS = 2000;
const MAX_CONTROL_INPUT = 131_072;
const MAX_CONTROL_REPLY_BYTES = 8 * 1024 * 1024;

function reply(socket: import("node:net").Socket, payload: unknown): void {
  socket.end(`${JSON.stringify(payload)}\n`);
}

async function startControlSocket(jobId: string, proc: PtyProc | Bun.Subprocess): Promise<ControlSocket | undefined> {
  if (!proc.terminal) return undefined;
  const dir = join(stateDir(), "pty-control");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch {}
    const path = join(dir, `${jobId}.sock`);
    try { unlinkSync(path); } catch {}
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      const parts: string[] = [];
      let inputLength = 0;
      let tail = "";
      let sawNewline = false;
      let handled = false;

      const handle = (input: string) => {
        if (handled) return;
        if (input === "y\r") {
          handled = true;
          if (proc.exitCode !== null || !proc.terminal) return void socket.end("err");
          try {
            proc.terminal.write(input);
            socket.end("ok");
          } catch {
            socket.end("err");
          }
          return;
        }
        const newline = input.indexOf("\n");
        if (newline < 0) return;
        handled = true;
        let request: ControlRequest;
        try { request = JSON.parse(input.slice(0, newline)); } catch {
          return reply(socket, { ok: false });
        }
        if (proc.exitCode !== null || !proc.terminal) return reply(socket, { ok: false });
        try {
          if (request.type === "screen") {
            const screen = getScreen(jobId);
            return reply(socket, screen === null ? { ok: false } : { ok: true, screen });
          }
          if (request.type === "input") {
            const data = request.data;
            if (typeof data !== "string" || data.length > 65_536) return reply(socket, { ok: false });
            proc.terminal.write(data);
            return reply(socket, { ok: true });
          }
          if (request.type === "approve") {
            proc.terminal.write("y\r");
            return reply(socket, { ok: true });
          }
          reply(socket, { ok: false });
        } catch {
          reply(socket, { ok: false });
        }
      };

      const flush = () => {
        const input = parts.join("");
        parts.length = 0;
        inputLength = 0;
        tail = "";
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
        tail = text.length >= 2 ? text.slice(-2) : (tail + text).slice(-2);
        if (sawNewline || (inputLength === 2 && tail === "y\r")) flush();
      });
      socket.on("end", () => {
        if (handled || inputLength === 0) return;
        flush();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    try { chmodSync(path, 0o600); } catch {}
    server.unref();
    return { server, path };
  } catch {
    return undefined;
  }
}

export class ControlTransportError extends Error {
  constructor(readonly statusCode: 504 | 500, message: string) {
    super(message);
    this.name = "ControlTransportError";
  }
}

function requestControl<T extends { ok: boolean }>(controlPath: string, request: ControlRequest): Promise<T | null> {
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
    const timer = setTimeout(() => finish(null, new ControlTransportError(504, "PTY control request timed out")), CONTROL_TIMEOUT_MS);
    socket.setEncoding("utf8");
    socket.on("connect", () => { socket.end(`${JSON.stringify(request)}\n`); });
    socket.on("data", (chunk) => {
      replyText += chunk;
      if (replyText.length > MAX_CONTROL_REPLY_BYTES) {
        finish(null, new ControlTransportError(500, "PTY control reply too large"));
      }
    });
    socket.on("end", () => {
      try {
        const parsed = JSON.parse(replyText) as T;
        finish(parsed?.ok ? parsed : null);
      } catch {
        finish(null, new ControlTransportError(500, "invalid PTY control reply"));
      }
    });
    socket.on("error", () => finish(null, new ControlTransportError(500, "PTY control socket error")));
  });
}

export async function writeJobApproval(controlPath: string): Promise<boolean> {
  try {
    const result = await requestControl<{ ok: boolean }>(controlPath, { type: "approve" });
    return result?.ok === true;
  } catch {
    return false;
  }
}

export async function readJobScreen(controlPath: string): Promise<string | null> {
  try {
    const result = await requestControl<{ ok: boolean; screen: string }>(controlPath, { type: "screen" });
    return result?.screen ?? null;
  } catch {
    return null;
  }
}

export async function sendJobInput(controlPath: string, data: string): Promise<boolean> {
  const result = await requestControl<{ ok: boolean }>(controlPath, { type: "input", data });
  return result !== null;
}

export async function registerJob(
  proc: PtyProc | Bun.Subprocess,
  log?: string,
  meta?: { cwd?: string; command?: string; background?: boolean; spawnMode?: "fast" | "shell" },
): Promise<string> {
  const jobId = `pty-${++jobSeq}-${proc.pid}`;
  const control = await startControlSocket(jobId, proc);
  const screen = terminals.get(proc);
  const record: PtyJobRecord = {
    jobId,
    pid: proc.pid,
    log,
    cwd: meta?.cwd,
    command: meta?.command,
    startedAt: Date.now(),
    background: meta?.background,
    spawnMode: meta?.spawnMode,
    controlPath: control?.path,
  };
  queuePersistedUpdate((records) => { records.push(record); });
  // Detached CLI jobs exit before the batched 50 ms timer can fire.
  if (meta?.background) await flushPersistedUpdates();
  jobs.set(jobId, { proc, log, control, screen });
  const finish = (code: number | null) => {
    jobs.delete(jobId);
    closeControlSocket(control);
    screen?.dispose();
    void markPersistedJobExited(jobId, code);
  };
  proc.exited.then((code) => finish(code ?? null), () => finish(null));
  evictStaleJobs();
  return jobId;
}

const JOB_RETENTION_MS = 60 * 60 * 1000;

let exitFlushPromise: Promise<void> | null = null;

async function markPersistedJobExited(jobId: string, exitCode: number | null): Promise<void> {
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

function pruneExpiredJobs(records: PtyJobRecord[], isAlive: (record: PtyJobRecord) => boolean): PtyJobRecord[] {
  const now = Date.now();
  return records.filter((r) => {
    if (isAlive(r)) return true;
    const finished = r.finishedAt ?? r.startedAt;
    return now - finished <= JOB_RETENTION_MS;
  });
}

export function getJob(jobId: string): PtyJob | undefined {
  return jobs.get(jobId);
}

export function getScreen(jobId: string): string | null {
  const screen = jobs.get(jobId)?.screen;
  if (!screen) return null;
  return screen.getRenderedScreen();
}

export const MAX_LIVE_JOBS = 16;

export function liveJobCount(): number {
  let live = 0;
  for (const job of jobs.values()) {
    if (job.proc.exitCode === null) live++;
  }
  return live;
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

export async function listJobs(): Promise<Array<PtyJobRecord & { live: boolean; status: string; approvable: boolean }>> {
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
        approvable: r.finishedAt === undefined && r.controlPath !== undefined && existsSync(r.controlPath),
      };
    });
  } finally {
    if (perfStatsEnabled) perfStats.listJobsMs += performance.now() - timing;
  }
}

export interface ControlTarget {
  pid: number;
  controlPath: string;
  approvable: boolean;
}

// Interactive control requests can reuse the owning process's in-memory socket
// instead of re-reading every persisted job (lock + rewrite + liveness checks).
export async function getControlTarget(
  jobId: string,
  listJobsFn: typeof listJobs = listJobs,
): Promise<ControlTarget | undefined> {
  const local = jobs.get(jobId);
  if (local?.control?.path) {
    if (perfStatsEnabled) perfStats.controlFastHits++;
    return {
      pid: local.proc.pid,
      controlPath: local.control.path,
      approvable: local.proc.exitCode === null,
    };
  }
  if (perfStatsEnabled) perfStats.controlFallbacks++;
  const record = (await listJobsFn()).find((job) => job.jobId === jobId);
  if (!record?.controlPath) return undefined;
  return {
    pid: record.pid,
    controlPath: record.controlPath,
    approvable: record.approvable,
  };
}

export interface StopJobDeps {
  listJobs?: typeof listJobs;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep?: (ms: number) => Promise<void> | void;
  localProc?: () => { pid: number; exitCode: number | null; exited: Promise<number> } | undefined;
}

type StopJobResult =
  | { ok: true; jobId: string; pid: number }
  | { ok: false; reason: "not-found" | "exited" | "error"; message: string };

export async function stopJob(jobId: string, deps?: StopJobDeps): Promise<StopJobResult> {
  const listJobsImpl = deps?.listJobs ?? listJobs;
  const kill = deps?.kill ?? ((pid, signal) => process.kill(pid, signal));
  const sleep = deps?.sleep ?? (async (ms) => { await Bun.sleep(ms); });
  const localProc = deps?.localProc ?? (() => jobs.get(jobId)?.proc);

  const local = localProc();
  if (local) {
    if (local.exitCode !== null) {
      return { ok: false, reason: "exited", message: `Job ${jobId} is already exited.` };
    }
    try {
      try { kill(local.pid, "SIGCONT"); } catch { /* ignore */ }
      kill(local.pid, "SIGTERM");
      const exited = await Promise.race([
        local.exited.then(() => true),
        (async () => { await sleep(500); return false; })(),
      ]);
      if (exited) return { ok: true, jobId, pid: local.pid };
      try { kill(local.pid, "SIGKILL"); } catch { /* ignore */ }
      return { ok: true, jobId, pid: local.pid };
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return { ok: false, reason: "error", message: `Could not stop ${jobId} (pid ${local.pid}): ${detail}` };
    }
  }

  const all = await listJobsImpl();
  const job = all.find((item) => item.jobId === jobId);
  if (!job) return { ok: false, reason: "not-found", message: `Unknown job: ${jobId}` };
  if (!job.live) return { ok: false, reason: "exited", message: `Job ${jobId} is already exited.` };

  try {
    // Wake a SIGSTOP'd process so the terminate signal is actually delivered.
    try { kill(job.pid, "SIGCONT"); } catch { /* ignore */ }
    kill(job.pid, "SIGTERM");
    for (let i = 0; i < 10; i++) {
      try { kill(job.pid, 0); } catch { return { ok: true, jobId, pid: job.pid }; }
      await sleep(50);
    }
    try { kill(job.pid, "SIGKILL"); } catch { /* ignore */ }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: "error", message: `Could not stop ${jobId} (pid ${job.pid}): ${detail}` };
  }
  return { ok: true, jobId, pid: job.pid };
}

let logSeq = 0;
// Counter suffix keeps two logs created in the same millisecond distinct.
export function backgroundLogPath(): string {
  return `${tmpdir()}/use-code-cli-exec-${Date.now()}-${++logSeq}.log`;
}
