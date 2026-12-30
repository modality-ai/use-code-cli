/**
 * Observability for silently-missed schedule dispatches.
 *
 * schedule-dispatch runs on a one-minute tick from the resident server. When
 * the host sleeps or the process is paused, the tick simply does not fire and
 * the occurrence disappears without a trace: no dispatch marker is ever
 * written, so nothing in schedule.json records that it was due. This module
 * keeps a minute heartbeat on disk so the next tick can notice the gap,
 * enumerate the occurrences that fell inside it, and record them in the
 * session's transcript with the reason they were not executed.
 */
import { readFileSync } from "node:fs";
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { cronMatchesMinute, scheduleLocalParts } from "./cron";
import type { ScheduleEntry } from "./stores/helper/schedule-entry";
import { findOfflineTranscriptPath } from "./sessions";
import { useCodeCliDir } from "./state-paths";

/** One minute tick, plus slack for a slow tick that is still on time. */
export const GAP_THRESHOLD_MS = 2 * 60 * 1000;
/** How far back a gap is scanned for missed occurrences. */
export const MAX_GAP_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export interface SchedulerHeartbeat {
  /** Epoch ms of the last completed tick. */
  at: number;
  /** Server process that ran it; a changed pid means the server restarted. */
  pid: number;
}

export function schedulerHeartbeatFile(stateDir: string = useCodeCliDir()): string {
  return join(stateDir, "schedule-dispatch-heartbeat.json");
}

export function readSchedulerHeartbeat(path: string = schedulerHeartbeatFile()): SchedulerHeartbeat | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<SchedulerHeartbeat>;
    if (typeof raw.at !== "number" || typeof raw.pid !== "number") return null;
    return { at: raw.at, pid: raw.pid };
  } catch {
    return null;
  }
}

/** Atomic replace, so a tick reading mid-write never sees a torn record. */
export async function writeSchedulerHeartbeat(
  heartbeat: SchedulerHeartbeat,
  path: string = schedulerHeartbeatFile(),
): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(heartbeat), "utf8");
    await rename(tmp, path);
  } catch {
    // Best effort: without the record the next tick just can't detect a gap.
  }
}

/**
 * Occurrences of one entry that matched its cron between `from` and `to`
 * (exclusive of `to`) but have no dispatch marker at all. A marker of any
 * state is excluded: pending/failed occurrences already retry through
 * isRetryableDispatch, and sent ones are done.
 */
export function missedOccurrences(entry: ScheduleEntry, from: Date, to: Date): string[] {
  if (entry.deletedAt !== null || !entry.enabled || !entry.runnable) return [];

  const fromMs = Math.max(from.getTime(), to.getTime() - MAX_GAP_LOOKBACK_MS);
  const toMs = to.getTime();
  if (toMs <= fromMs) return [];

  let startDateKey: string;
  try {
    startDateKey = scheduleLocalParts(new Date(entry.startsAt), entry.timing.timeZone).dateKey;
  } catch {
    return [];
  }

  const missed: string[] = [];
  // First whole minute strictly after `from`.
  const first = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  for (let t = first; t < toMs; t += 60_000) {
    const at = new Date(t);
    let local: ReturnType<typeof scheduleLocalParts>;
    try {
      local = scheduleLocalParts(at, entry.timing.timeZone);
    } catch {
      return [];
    }
    if (local.dateKey < startDateKey) continue;
    if (entry.endsOn !== null && local.dateKey > entry.endsOn) continue;
    if (!cronMatchesMinute(entry.timing.cron, at, entry.timing.timeZone)) continue;
    const occurrence = `${local.dateKey}T${local.time}`;
    if (entry.dispatches[occurrence]) continue;
    // A DST fall-back repeats a local minute; record it once.
    if (!missed.includes(occurrence)) missed.push(occurrence);
  }
  return missed;
}

/** Why the tick gap most likely happened, phrased as something a reader can act on. */
function gapReason(previous: SchedulerHeartbeat, now: Date): string {
  const seconds = Math.round((now.getTime() - previous.at) / 1000);
  if (previous.pid !== process.pid) {
    return `no tick ran for ${seconds}s; the scheduler server was restarted in between (pid ${previous.pid} -> ${process.pid})`;
  }
  return `no tick ran for ${seconds}s; the host was most likely asleep, or the scheduler process was paused`;
}

/** The note appended to the session transcript for one entry's missed occurrences. */
export function formatMissedNote(
  entry: ScheduleEntry,
  missed: string[],
  previous: SchedulerHeartbeat,
  now: Date,
): string {
  const cron = entry.timing.cron;
  const tz = entry.timing.timeZone;
  return [
    `Scheduled run did not execute: ${entry.whatToDo}`,
    "",
    `Missed occurrence(s): ${missed.join(", ")}`,
    `Cron "${cron}" (${tz}) was due during a scheduler gap from ${new Date(previous.at).toISOString()} to ${now.toISOString()}.`,
    `Reason: ${gapReason(previous, now)}.`,
    "No dispatch marker exists for these occurrences, so nothing was sent and they will not be retried automatically.",
    `Entry ${entry.id}. A manual run is still possible: use-code-cli schedulers ${entry.id}`,
  ].join("\n");
}

/**
 * Append an isMeta system note to a session's transcript. A system entry is
 * inert for the agent: unlike a user entry it is never replayed as a prompt on
 * resume, but it stays in the file next to the turn it explains.
 */
export async function appendScheduleNote(sessionId: string, text: string): Promise<boolean> {
  const path = await findOfflineTranscriptPath(sessionId);
  if (!path) return false;
  const entry = {
    type: "system",
    subtype: "schedule_missed",
    level: "warning",
    content: text,
    isMeta: true,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId,
  };
  try {
    await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}
