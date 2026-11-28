import { Terminal } from "@xterm/headless";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
// Bound the replay retained for a job whose screen is never requested.
const MAX_SCREEN_REPLAY_BYTES = 4 * 1024 * 1024;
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

function stateDir(): string {
  return join(process.env.HOME || homedir(), ".use-code-cli");
}

function jobsFile(): string {
  return join(stateDir(), "pty-jobs.json");
}

function jobsLock(): string {
  return join(stateDir(), "pty-jobs.lock");
}

function ensureStateDir(): void {
  try { mkdirSync(stateDir(), { recursive: true }); } catch {}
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

// One lock covers the whole read-modify-write; separate locks would let
// concurrent registrations and exits overwrite each other's records.
async function updatePersistedJobs(update: (records: PtyJobRecord[]) => void): Promise<PtyJobRecord[]> {
  if (!persistJobs) {
    const records = [...memoryRecords];
    update(records);
    memoryRecords = records;
    return records;
  }
  let updated: PtyJobRecord[] | undefined;
  try {
    return await withLock(jobsLock(), () => {
      const records = readPersistedJobsSync();
      update(records);
      updated = records;
      ensureStateDir();
      try { writeFileSync(jobsFile(), JSON.stringify(records, null, 2)); } catch {}
      return records;
    }, { staleMs: 60000 });
  } catch {
    // State dir (or HOME) may be gone (e.g. temp dir cleaned up during tests);
    // persistence is best-effort and must never surface as an unhandled error.
    // A lock-release failure can happen after the callback already ran; reusing
    // its result avoids applying the update a second time.
    if (updated) return updated;
    try {
      const records = readPersistedJobsSync();
      update(records);
      return records;
    } catch {
      return [];
    }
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
function flushPersistedUpdates(): Promise<void> {
  if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined; }
  const run = flushChain.then(async () => {
    if (pendingUpdates.length === 0) return;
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
  try { process.kill(pid, 0); return true; } catch { return false; }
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
  const env = stripClaudeVars(process.env);
  env.TERM = "xterm-256color";
  return env;
}

interface SpawnPtyOptions {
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
  const env = opts?.fast ? stripClaudeVars({ ...cleanEnv(), ...opts.env }) : cleanEnv();
  const batchOutput = opts?.batchOutput !== false;
  let term: Terminal | undefined;
  let replay: Uint8Array[] = [];
  let replayBytes = 0;
  const screen: ScreenBuffer = {
    ensure() {
      if (!term) {
        // buffer.active is a proposed xterm API; pty-screen needs it to read the frame.
        term = new Terminal({
          cols: opts?.cols ?? 120,
          rows: opts?.rows ?? 40,
          scrollback: 0,
          allowProposedApi: true,
        });
        for (const chunk of replay) term.write(chunk);
        replay = [];
        replayBytes = 0;
      }
      return term;
    },
    dispose() {
      term?.dispose();
      term = undefined;
      replay = [];
      replayBytes = 0;
    },
  };
  let pending: Uint8Array[] = [];
  let batchScheduled = false;

  function flushOutput(): void {
    batchScheduled = false;
    if (pending.length === 0) return;
    const chunks = pending;
    pending = [];
    if (chunks.length === 1) {
      const [only] = chunks;
      if (only) onData?.(only);
      return;
    }
    let size = 0;
    for (const chunk of chunks) size += chunk.length;
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    onData?.(merged);
  }

  const proc = Bun.spawn(argv, {
    cwd,
    env,
    terminal: {
      cols: opts?.cols ?? 120,
      rows: opts?.rows ?? 40,
      data: (_terminal, data) => {
        if (term) {
          term.write(data);
        } else {
          replay.push(data);
          replayBytes += data.length;
          while (replayBytes > MAX_SCREEN_REPLAY_BYTES && replay.length > 1) {
            replayBytes -= replay.shift()!.length;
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
  }) as PtyProc;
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
      let input = "";
      let handled = false;

      const handle = () => {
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

      socket.on("data", (chunk) => {
        input += chunk;
        if (input.length > MAX_CONTROL_INPUT) socket.destroy();
        else handle();
      });
      socket.on("end", handle);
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
    socket.on("data", (chunk) => { replyText += chunk; });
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
  return new Promise((resolve) => {
    const socket = createConnection(controlPath);
    let settled = false;
    let reply = "";
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), CONTROL_TIMEOUT_MS);
    socket.setEncoding("utf8");
    socket.on("connect", () => { socket.end("y\r"); });
    socket.on("data", (chunk) => { reply += chunk; });
    socket.on("end", () => finish(reply.includes("ok")));
    socket.on("error", () => finish(false));
  });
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

async function markPersistedJobExited(jobId: string, exitCode: number | null): Promise<void> {
  queuePersistedUpdate((records) => {
    const rec = records.find((r) => r.jobId === jobId);
    if (!rec) return;
    rec.finishedAt = Date.now();
    rec.exitCode = exitCode;
  });
  // A process exit is a durability boundary: land pending writes now, and
  // batch with any other exits resolved in the same tick.
  await flushPersistedUpdates();
}

function pruneExpiredJobs(records: PtyJobRecord[]): PtyJobRecord[] {
  const now = Date.now();
  return records.filter((r) => {
    if (isPidAlive(r.pid)) return true;
    const finished = r.finishedAt ?? r.startedAt;
    return now - finished <= JOB_RETENTION_MS;
  });
}

export function getJob(jobId: string): PtyJob | undefined {
  return jobs.get(jobId);
}

export function getScreen(jobId: string): string | null {
  const term = jobs.get(jobId)?.screen?.ensure();
  if (!term) return null;
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < term.rows; y++) {
    lines.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? "");
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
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
  await flushPersistedUpdates();
  const records = await updatePersistedJobs((items) => {
    const kept = pruneExpiredJobs(items);
    items.splice(0, items.length, ...kept);
  });
  return records.map((r) => {
    const live = isPidAlive(r.pid);
    return {
      ...r,
      live,
      status: live ? "running" : "exited",
      approvable: r.finishedAt === undefined && r.controlPath !== undefined && existsSync(r.controlPath),
    };
  });
}

export interface StopJobDeps {
  listJobs?: typeof listJobs;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep?: (ms: number) => Promise<void> | void;
}

type StopJobResult =
  | { ok: true; jobId: string; pid: number }
  | { ok: false; reason: "not-found" | "exited" | "error"; message: string };

export async function stopJob(jobId: string, deps?: StopJobDeps): Promise<StopJobResult> {
  const all = await (deps?.listJobs ?? listJobs)();
  const job = all.find((item) => item.jobId === jobId);
  if (!job) return { ok: false, reason: "not-found", message: `Unknown job: ${jobId}` };
  if (!job.live) return { ok: false, reason: "exited", message: `Job ${jobId} is already exited.` };

  const kill = deps?.kill ?? ((pid, signal) => process.kill(pid, signal));
  const sleep = deps?.sleep ?? (async (ms) => { await Bun.sleep(ms); });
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
