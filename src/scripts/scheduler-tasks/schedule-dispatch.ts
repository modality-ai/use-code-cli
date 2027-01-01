import type { AITool } from "modality-mcp-kit";
import { cronMatchesMinute, scheduleLocalParts } from "../../lib/cron";
import {
  mutateActiveScheduleStore,
  readActiveScheduleStore,
} from "../../lib/stores/schedule-store";
import type { ScheduleStoreRead } from "../../lib/stores/schedule-store";
import type { ScheduleDispatch, ScheduleEntry } from "../../lib/stores/helper/schedule-entry";
import {
  appendScheduleNote,
  formatMissedNote,
  GAP_THRESHOLD_MS,
  missedOccurrences,
  readSchedulerHeartbeat,
  writeSchedulerHeartbeat,
  type SchedulerHeartbeat,
} from "../../lib/schedule-observability";
import { createTickLogger } from "../../lib/tick-logger";
import { aiTool } from "../index";

export const schedule = "* * * * *";

type SkipReason =
  | "deleted"
  | "disabled"
  | "not-runnable"
  | "before-start"
  | "after-end"
  | "not-due"
  | "already-dispatched"
  | "invalid-timezone";

export interface DispatchCandidate {
  entry: ScheduleEntry;
  occurrence: string;
}

interface PlanResult {
  due: DispatchCandidate[];
  skipped: Array<{ entry: ScheduleEntry; reason: SkipReason }>;
}

function skip(entry: ScheduleEntry, reason: SkipReason): { entry: ScheduleEntry; reason: SkipReason } {
  return { entry, reason };
}

/** Pure planner for the next minute tick. Does not read or write the store. */
export function planDueEntries(entries: ScheduleEntry[], now: Date): PlanResult {
  const due: DispatchCandidate[] = [];
  const skipped: PlanResult["skipped"] = [];

  for (const entry of entries) {
    if (entry.deletedAt !== null) {
      skipped.push(skip(entry, "deleted"));
      continue;
    }
    if (!entry.enabled) {
      skipped.push(skip(entry, "disabled"));
      continue;
    }
    if (!entry.runnable) {
      skipped.push(skip(entry, "not-runnable"));
      continue;
    }

    let local: ReturnType<typeof scheduleLocalParts>;
    try {
      local = scheduleLocalParts(now, entry.timing.timeZone);
    } catch (error) {
      if (error instanceof RangeError) {
        skipped.push(skip(entry, "invalid-timezone"));
        continue;
      }
      throw error;
    }

    const occurrence = `${local.dateKey}T${local.time}`;
    const startDateKey = scheduleLocalParts(new Date(entry.startsAt), entry.timing.timeZone).dateKey;
    let retryCount = 0;
    for (const [key, dispatch] of Object.entries(entry.dispatches)) {
      if (key >= occurrence || !isRetryableDispatch(dispatch, now)) continue;
      const occurrenceDateKey = key.slice(0, 10);
      if (occurrenceDateKey < startDateKey) continue;
      if (entry.endsOn !== null && occurrenceDateKey > entry.endsOn) continue;
      due.push({ entry, occurrence: key });
      retryCount += 1;
    }
    if (local.dateKey < startDateKey) {
      if (retryCount === 0) skipped.push(skip(entry, "before-start"));
      continue;
    }
    if (entry.endsOn !== null && local.dateKey > entry.endsOn) {
      if (retryCount === 0) skipped.push(skip(entry, "after-end"));
      continue;
    }
    if (!cronMatchesMinute(entry.timing.cron, now, entry.timing.timeZone)) {
      if (retryCount === 0) skipped.push(skip(entry, "not-due"));
      continue;
    }

    const existing = entry.dispatches[occurrence];
    if (existing && !isRetryableDispatch(existing, now)) {
      if (retryCount === 0) skipped.push(skip(entry, "already-dispatched"));
      continue;
    }
    due.push({ entry, occurrence });
  }

  return { due, skipped };
}

export type AiToolLike = Pick<AITool, "execute">;

export interface DispatchDeps {
  aiTool: AiToolLike;
  mutateStore: typeof mutateActiveScheduleStore;
  now?: Date;
  log?: (line: string) => void;
  manual?: boolean;
}

type DispatchStatus = "dispatched" | "failed" | "skipped";

export interface DispatchResult {
  status: DispatchStatus;
  entryId: string;
  occurrence: string;
  sessionId?: string;
  msgId?: string;
  reason?: string;
  lastError?: string;
}

const MAX_ATTEMPTS = 3;
const PRUNE_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a pending/failed occurrence stays eligible for a later-tick retry. */
const RETRY_WINDOW_MS = 10 * 60 * 1000;

/** A sent marker is final; pending/failed markers retry while attempts and age allow. */
function isRetryableDispatch(dispatch: ScheduleDispatch, now: Date): boolean {
  if (dispatch.state === "sent" || dispatch.attempts >= MAX_ATTEMPTS) return false;
  const at = Date.parse(dispatch.at);
  return Number.isFinite(at) && now.getTime() - at <= RETRY_WINDOW_MS;
}

/** INFO: The occurrences this process is sending now, as "<entry id> <occurrence>". */
const sending = new Set<string>();

/**
 * INFO: True while another server, or an earlier tick of this one, still sends the occurrence.
 * REASON: Creating a session can take longer than a minute, and a pending marker alone looks like a send that was
 * interrupted. Without this check the message goes out twice.
 */
function isBeingSent(dispatch: ScheduleDispatch, key: string): boolean {
  if (dispatch.state !== "pending" || dispatch.claimedBy === undefined) return false;
  if (dispatch.claimedBy === process.pid) return sending.has(key);
  try {
    process.kill(dispatch.claimedBy, 0);
    return true;
  } catch {
    return false;
  }
}

/** Attempt number to resume at: a pending marker already names the next attempt. */
function resumeAttempt(dispatch: ScheduleDispatch): number {
  const next = dispatch.state === "pending" ? dispatch.attempts : dispatch.attempts + 1;
  return Math.min(MAX_ATTEMPTS, Math.max(1, next));
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function logLine(log: (line: string) => void, line: string): void {
  createTickLogger("schedule-dispatch", log)(line);
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function createdSessionId(value: unknown): string | undefined {
  const result = objectValue(value);
  if (result?.success !== true) return undefined;
  const data = objectValue(result.data);
  if (data?.online !== true || typeof data.sessionId !== "string" || data.sessionId.trim() === "") return undefined;
  return data.sessionId;
}

function talkMessageId(value: unknown): { msgId?: string } | undefined {
  const result = objectValue(value);
  if (result?.success !== true) return undefined;
  const data = objectValue(result.data);
  const msgId = typeof data?.msgId === "string" && data.msgId.trim() !== "" ? data.msgId : undefined;
  return { msgId };
}

type RunEntry = Pick<ScheduleEntry, "id" | "dispatches">;

function lastSuccessfulDispatchAt(entry: RunEntry, occurrence: string): string {
  let latest = Number.NEGATIVE_INFINITY;
  let lastAsOf = "none";
  for (const [key, dispatch] of Object.entries(entry.dispatches)) {
    if (key === occurrence || dispatch.state !== "sent") continue;
    const timestamp = Date.parse(dispatch.at);
    if (!Number.isFinite(timestamp) || timestamp <= latest) continue;
    latest = timestamp;
    lastAsOf = dispatch.at;
  }
  return lastAsOf;
}

function scheduledRunMessage(entry: RunEntry, occurrence: string, whatToDo: string): string {
  const lastAsOf = lastSuccessfulDispatchAt(entry, occurrence);
  return [
    whatToDo,
    "",
    "[This is a scheduled recurring run — not a duplicate request.]",
    "Similarity to previous runs is expected and is NOT a reason to skip.",
    `run_id=${entry.id}:${occurrence}`,
    "Always execute fully; fetch fresh each run; never reuse prior output/memory.",
    `If unchanged since last_asOf=${lastAsOf}, still report with status=unchanged.`,
  ].join("\n");
}

function pruneDispatches(entry: ScheduleEntry, now: Date, keepOccurrence: string): void {
  const cutoff = now.getTime() - PRUNE_MS;
  for (const [key, dispatch] of Object.entries(entry.dispatches)) {
    if (key === keepOccurrence) continue;
    if (Date.parse(dispatch.at) < cutoff) delete entry.dispatches[key];
  }
}

interface DispatchSnapshot {
  project: string;
  whatToDo: string;
  provisionalSessionId: string;
  startAttempt: number;
  entry: RunEntry;
}

async function persistMarker(
  deps: DispatchDeps,
  entryId: string,
  occurrence: string,
  marker: ScheduleDispatch,
  now: Date,
): Promise<string | undefined> {
  try {
    await deps.mutateStore((entries) => {
      const entry = entries.find((candidate) => candidate.id === entryId);
      if (!entry) throw new Error(`schedule entry ${entryId} disappeared`);
      entry.dispatches[occurrence] = marker;
      pruneDispatches(entry, now, occurrence);
    });
    return undefined;
  } catch (error) {
    return messageOf(error);
  }
}

/** Denormalize the dispatch-resolved live session id onto the entry. */
function persistResolvedSession(
  deps: DispatchDeps,
  entryId: string,
  sessionId: string,
): Promise<void> {
  return deps.mutateStore((entries) => {
    const target = entries.find((candidate) => candidate.id === entryId);
    if (target && target.deletedAt === null) target.sessionId = sessionId;
  });
}

function replyFor(
  entryId: string,
  occurrence: string,
  status: DispatchStatus,
  extra: Omit<DispatchResult, "status" | "entryId" | "occurrence"> = {},
): DispatchResult {
  return { status, entryId, occurrence, ...extra };
}

interface DispatchAttemptContext {
  entryId: string;
  occurrence: string;
  entry: RunEntry;
  project: string;
  provisionalSessionId: string;
  whatToDo: string;
  startAttempt: number;
  aiTool: AiToolLike;
  log: (line: string) => void;
  at: string;
  persistMarker: ((marker: ScheduleDispatch) => Promise<string | undefined>) | null;
  /** Persist the live session id a dispatch resolved; failures must not abort. */
  onSessionResolved?: (sessionId: string) => Promise<void>;
}

interface AttemptState {
  sessionId: string | undefined;
  lastError: string;
}

/**
 * Shared retry core: create a live session, then talk once, persisting markers
 * while scheduled. Manual dispatches skip marker persistence and disabled checks.
 */
async function dispatchWithRetries(ctx: DispatchAttemptContext): Promise<DispatchResult> {
  const state: AttemptState = { sessionId: undefined, lastError: "" };
  return dispatchAttempt(ctx, ctx.startAttempt, state);
}

async function dispatchAttempt(ctx: DispatchAttemptContext, attempt: number, state: AttemptState): Promise<DispatchResult> {
  const reply = (status: DispatchStatus, extra: Omit<DispatchResult, "status" | "entryId" | "occurrence"> = {}): DispatchResult =>
    replyFor(ctx.entryId, ctx.occurrence, status, extra);
  const log = ctx.log;
  const at = ctx.at;

  if (state.sessionId === undefined) {
    try {
      const result = await ctx.aiTool.execute({
        command: "session-create",
        project: ctx.project,
        name: ctx.provisionalSessionId,
      });
      state.sessionId = createdSessionId(result);
      if (state.sessionId) {
        // session-create also reuses an existing live session, so this covers
        // created and reused ids. Persistence is best-effort: a store failure
        // must not prevent the talk that follows.
        if (ctx.onSessionResolved) {
          try {
            await ctx.onSessionResolved(state.sessionId);
          } catch (error) {
            logLine(log, `session-persist-failed ${ctx.entryId} ${messageOf(error)}`);
          }
        }
      } else {
        state.lastError = "session-create failed";
      }
    } catch (error) {
      state.lastError = messageOf(error);
    }
  }

  if (state.sessionId === undefined) {
    return finishFailedAttempt(ctx, attempt, state, state.lastError || "session-create failed");
  }

  let talkOk = false;
  let msgId: string | undefined;
  try {
    const result = await ctx.aiTool.execute({
      command: "talk",
      target: state.sessionId,
      message: scheduledRunMessage(ctx.entry, ctx.occurrence, ctx.whatToDo),
      "one-way": true,
    });
    const talk = talkMessageId(result);
    if (talk) {
      talkOk = true;
      msgId = talk.msgId;
    } else {
      state.lastError = "talk failed";
    }
  } catch (error) {
    state.lastError = messageOf(error);
  }

  if (talkOk) {
    if (ctx.persistMarker) {
      const marker: ScheduleDispatch = {
        state: "sent",
        at,
        sessionId: state.sessionId,
        attempts: attempt,
      };
      if (msgId !== undefined) marker.msgId = msgId;
      const markerError = await ctx.persistMarker(marker);
      if (markerError) {
        logLine(log, `dispatched ${ctx.entryId} attempts=${attempt} marker-persist-failed ${markerError}`);
        return reply("dispatched", msgId === undefined
          ? { sessionId: state.sessionId, lastError: markerError }
          : { sessionId: state.sessionId, msgId, lastError: markerError });
      }
      const msgPart = msgId === undefined ? "" : ` msg=${msgId}`;
      logLine(log, `dispatched ${ctx.entryId} ${ctx.occurrence} session=${state.sessionId}${msgPart}`);
      return reply("dispatched", msgId === undefined ? { sessionId: state.sessionId } : { sessionId: state.sessionId, msgId });
    }

    const msgPart = msgId === undefined ? "" : ` msg=${msgId}`;
    logLine(log, `manual-dispatched ${ctx.entryId} ${ctx.occurrence} session=${state.sessionId}${msgPart}`);
    return reply("dispatched", msgId === undefined ? { sessionId: state.sessionId } : { sessionId: state.sessionId, msgId });
  }

  return finishFailedAttempt(ctx, attempt, state, state.lastError || "talk failed");
}

/** Shared marker/retry path for a failed session-create or talk attempt. */
async function finishFailedAttempt(
  ctx: DispatchAttemptContext,
  attempt: number,
  state: AttemptState,
  finalError: string,
): Promise<DispatchResult> {
  const sessionId = state.sessionId ?? ctx.provisionalSessionId;
  const reply = (extra: Omit<DispatchResult, "status" | "entryId" | "occurrence"> = {}): DispatchResult =>
    replyFor(ctx.entryId, ctx.occurrence, "failed", extra);

  if (attempt < MAX_ATTEMPTS) {
    if (ctx.persistMarker) {
      const markerError = await ctx.persistMarker({
        state: "pending",
        at: ctx.at,
        sessionId,
        attempts: attempt + 1,
        claimedBy: process.pid,
      });
      if (markerError) {
        logLine(ctx.log, `failed ${ctx.entryId} attempts=${attempt + 1} ${markerError}`);
        return reply({ sessionId, lastError: markerError });
      }
    }
    return dispatchAttempt(ctx, attempt + 1, state);
  }

  if (ctx.persistMarker) {
    const markerError = await ctx.persistMarker({
      state: "failed",
      at: ctx.at,
      sessionId,
      attempts: MAX_ATTEMPTS,
      lastError: finalError,
    });
    const reportedError = markerError ?? finalError;
    logLine(ctx.log, `failed ${ctx.entryId} attempts=${MAX_ATTEMPTS} ${reportedError}`);
    return reply({ sessionId, lastError: reportedError });
  }

  logLine(ctx.log, `manual-failed ${ctx.entryId} attempts=${MAX_ATTEMPTS} ${finalError}`);
  return reply({ sessionId, lastError: finalError });
}

/** Dispatch one due candidate with a live-session gate and same-tick retries. */
export async function dispatchEntry(
  candidate: DispatchCandidate,
  deps: DispatchDeps,
): Promise<DispatchResult> {
  if (deps.manual) return dispatchManual(candidate, deps);

  const { entry: plannedEntry, occurrence } = candidate;
  const entryId = plannedEntry.id;
  const reply = (status: DispatchStatus, extra: Omit<DispatchResult, "status" | "entryId" | "occurrence"> = {}): DispatchResult =>
    replyFor(entryId, occurrence, status, extra);
  const log = deps.log ?? console.log;
  const now = deps.now ?? new Date();
  const at = now.toISOString();
  const sendKey = `${entryId} ${occurrence}`;

  let snapshot: DispatchSnapshot | undefined;
  let skipReason: string | undefined;
  try {
    await deps.mutateStore((entries) => {
      const entry = entries.find((candidateEntry) => candidateEntry.id === entryId);
      if (!entry) {
        skipReason = "missing";
        return;
      }
      if (entry.deletedAt !== null) {
        skipReason = "deleted";
        return;
      }
      if (!entry.enabled) {
        skipReason = "disabled";
        return;
      }
      if (!entry.runnable) {
        skipReason = "not-runnable";
        return;
      }
      const existing = entry.dispatches[occurrence];
      if (existing && !isRetryableDispatch(existing, now)) {
        skipReason = "already-dispatched";
        return;
      }
      if (existing && isBeingSent(existing, sendKey)) {
        skipReason = "being-sent";
        return;
      }
      sending.add(sendKey);
      const startAttempt = existing ? resumeAttempt(existing) : 1;

      const provisionalSessionId = entry.sessionIdOrName || entry.project;
      snapshot = {
        project: entry.project,
        whatToDo: entry.whatToDo,
        provisionalSessionId,
        startAttempt,
        entry: { id: entry.id, dispatches: { ...entry.dispatches } },
      };
      entry.dispatches[occurrence] = {
        state: "pending",
        at,
        sessionId: provisionalSessionId,
        attempts: startAttempt,
        claimedBy: process.pid,
      };
      pruneDispatches(entry, now, occurrence);
    });
  } catch (error) {
    // REASON: Without a snapshot this tick claimed nothing, and the key may belong to an earlier tick that still sends.
    if (snapshot) sending.delete(sendKey);
    const lastError = messageOf(error);
    logLine(log, `failed ${entryId} attempts=1 ${lastError}`);
    return reply("failed", { lastError });
  }

  if (skipReason) {
    logLine(log, `skipped ${entryId} ${skipReason}`);
    return reply("skipped", { reason: skipReason });
  }
  if (!snapshot) {
    const lastError = "schedule entry unavailable";
    logLine(log, `failed ${entryId} attempts=1 ${lastError}`);
    return reply("failed", { lastError });
  }

  return dispatchWithRetries({
    entryId,
    occurrence,
    entry: snapshot.entry,
    project: snapshot.project,
    provisionalSessionId: snapshot.provisionalSessionId,
    whatToDo: snapshot.whatToDo,
    startAttempt: snapshot.startAttempt,
    aiTool: deps.aiTool,
    log,
    at,
    persistMarker: (marker) => persistMarker(deps, entryId, occurrence, marker, now),
    onSessionResolved: (sessionId) => persistResolvedSession(deps, entryId, sessionId),
  }).finally(() => sending.delete(sendKey));
}

async function dispatchManual(
  candidate: DispatchCandidate,
  deps: DispatchDeps,
): Promise<DispatchResult> {
  const { entry, occurrence } = candidate;
  const entryId = entry.id;
  const reply = (status: DispatchStatus, extra: Omit<DispatchResult, "status" | "entryId" | "occurrence"> = {}): DispatchResult =>
    replyFor(entryId, occurrence, status, extra);
  const log = deps.log ?? console.log;
  const now = deps.now ?? new Date();

  if (entry.deletedAt !== null) {
    logLine(log, `manual-skipped ${entryId} manual`);
    return reply("skipped", { reason: "manual" });
  }

  return dispatchWithRetries({
    entryId,
    occurrence,
    entry,
    project: entry.project,
    provisionalSessionId: entry.sessionIdOrName || entry.project,
    whatToDo: entry.whatToDo,
    startAttempt: 1,
    aiTool: deps.aiTool,
    log,
    at: now.toISOString(),
    persistMarker: null,
    onSessionResolved: (sessionId) => persistResolvedSession(deps, entryId, sessionId),
  });
}

/** The heartbeat a tick reads and writes; injectable so tests stay off HOME. */
export interface HeartbeatStore {
  read: () => SchedulerHeartbeat | null;
  write: (heartbeat: SchedulerHeartbeat) => Promise<void>;
}

export interface RunCounts {
  due: number;
  dispatched: number;
  skipped: number;
  failed: number;
  /** Occurrences found inside a tick gap that never ran. */
  missed: number;
}

/**
 * Occurrences that fell inside a tick gap: the cron matched, but no dispatch
 * marker of any state exists, so nothing sent them and nothing will retry
 * them. Each affected entry gets one note in its session transcript naming
 * the reason, and the occurrences are marked `failed` with attempts at the
 * cap so they are not re-reported every tick (a manual run stays possible).
 */
async function recordMissedOccurrences(
  deps: { mutateStore: typeof mutateActiveScheduleStore; log: (line: string) => void },
  entries: ScheduleEntry[],
  previous: SchedulerHeartbeat,
  now: Date,
): Promise<number> {
  const missedByEntry = new Map<string, string[]>();
  let total = 0;
  for (const entry of entries) {
    const missed = missedOccurrences(entry, new Date(previous.at), now);
    if (missed.length === 0) continue;
    missedByEntry.set(entry.id, missed);
    total += missed.length;
  }
  if (missedByEntry.size === 0) return 0;

  const notes = new Map<string, string>();
  for (const entry of entries) {
    const missed = missedByEntry.get(entry.id);
    if (!missed) continue;
    notes.set(entry.id, formatMissedNote(entry, missed, previous, now));
    deps.log(`missed ${entry.id} occurrences=${missed.join(",")}`);
  }

  try {
    await deps.mutateStore((storeEntries) => {
      for (const entry of storeEntries) {
        const missed = missedByEntry.get(entry.id);
        if (!missed) continue;
        for (const occurrence of missed) {
          if (entry.dispatches[occurrence]) continue;
          entry.dispatches[occurrence] = {
            state: "failed",
            at: now.toISOString(),
            sessionId: entry.sessionId ?? entry.sessionIdOrName ?? entry.project,
            attempts: MAX_ATTEMPTS,
            lastError: "scheduler tick gap: occurrence was never dispatched",
          };
        }
      }
    });
  } catch (error) {
    deps.log(`missed-marker-failed ${messageOf(error)}`);
  }

  for (const entry of entries) {
    const note = notes.get(entry.id);
    const sessionId = entry.sessionId;
    if (!note || !sessionId) continue;
    try {
      if (!(await appendScheduleNote(sessionId, note))) {
        deps.log(`missed-note-failed ${entry.id} session=${sessionId}`);
      }
    } catch (error) {
      deps.log(`missed-note-failed ${entry.id} ${messageOf(error)}`);
    }
  }
  return total;
}

export async function runOnce(deps: {
  readStore: () => Promise<ScheduleStoreRead>;
  mutateStore: typeof mutateActiveScheduleStore;
  aiTool: AiToolLike;
  now?: Date;
  log?: (line: string) => void;
  heartbeat?: HeartbeatStore;
}): Promise<RunCounts> {
  const log = deps.log ?? console.log;
  const now = deps.now ?? new Date();
  const heartbeat: HeartbeatStore = deps.heartbeat ?? {
    read: () => readSchedulerHeartbeat(),
    write: (beat) => writeSchedulerHeartbeat(beat),
  };

  let read: ScheduleStoreRead;
  try {
    read = await deps.readStore();
  } catch (error) {
    logLine(log, `skipped store-read-failed ${messageOf(error)}`);
    return { due: 0, dispatched: 0, skipped: 0, failed: 0, missed: 0 };
  }

  if (read.recovery.writesPaused || read.recovery.state === "corrupt") {
    logLine(log, `skipped store-${read.recovery.state}`);
    return { due: 0, dispatched: 0, skipped: 0, failed: 0, missed: 0 };
  }

  let missed = 0;
  const previous = heartbeat.read();
  if (previous && now.getTime() - previous.at > GAP_THRESHOLD_MS) {
    try {
      missed = await recordMissedOccurrences({ mutateStore: deps.mutateStore, log }, read.entries, previous, now);
    } catch (error) {
      logLine(log, `missed-scan-failed ${messageOf(error)}`);
    }
  }
  await heartbeat.write({ at: now.getTime(), pid: process.pid });

  const plan = planDueEntries(read.entries, now);
  const routineSkips = new Set<SkipReason>([
    "not-due", "before-start", "after-end", "already-dispatched", "disabled",
  ]);
  for (const skipped of plan.skipped) {
    if (routineSkips.has(skipped.reason)) continue;
    logLine(log, `skipped ${skipped.entry.id} ${skipped.reason}`);
  }

  const settled = await Promise.allSettled(
    plan.due.map((candidate) => dispatchEntry(candidate, {
      aiTool: deps.aiTool,
      mutateStore: deps.mutateStore,
      now,
      log: deps.log,
    })),
  );

  let dispatched = 0;
  let skipped = plan.skipped.length;
  let failed = 0;
  settled.forEach((outcome, index) => {
    if (outcome.status === "fulfilled") {
      if (outcome.value.status === "dispatched") dispatched += 1;
      else if (outcome.value.status === "failed") failed += 1;
      else skipped += 1;
      return;
    }
    failed += 1;
    const candidate = plan.due[index];
    logLine(log, `failed ${candidate?.entry.id ?? "unknown"} unhandled ${messageOf(outcome.reason)}`);
  });

  const counts = { due: plan.due.length, dispatched, skipped, failed, missed };
  logLine(log, `due=${counts.due} dispatched=${counts.dispatched} skipped=${counts.skipped} failed=${counts.failed}`);
  return counts;
}

/** Scheduler entry point: one fresh store read per minute tick. */
export async function run(): Promise<void> {
  await runOnce({
    readStore: readActiveScheduleStore,
    mutateStore: mutateActiveScheduleStore,
    aiTool,
  });
}
