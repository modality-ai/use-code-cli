import { readFile } from "node:fs/promises";
import { readJournalRecords } from "./pty";
import { isSessionId } from "./session-id";
import { stopLogPath } from "./session-stop-log";
import { isAlive } from "./sessions";

/** What is still known about a session whose registry file and transcript say nothing. */
interface EndedSession {
  name?: string;
  cwd?: string;
}

/**
 * Claude Code writes no transcript before the first message and deletes the
 * registry file on exit. What is left is our own: the stop log (for good) and,
 * for an hour after it ended, the terminal job that ran it. Null when neither
 * knows the id, or when a job is still running it (then it is only starting).
 * The caller has checked that it is not live.
 */
export async function endedSession(sessionId: string): Promise<EndedSession | null> {
  if (!isSessionId(sessionId)) return null;
  const jobs = readJournalRecords().filter((j) => j.command?.includes(`'${sessionId}'`));
  if (jobs.some((j) => j.finishedAt === undefined && isAlive(j.pid))) return null;
  const job = jobs.at(-1);
  const stop = (await stopLogOf(sessionId)) ?? {};
  if (!job && !stop.session) return null;
  const jobName = /--name '((?:[^']|'\\'')*)'/.exec(job?.command ?? "")?.[1]?.replaceAll("'\\''", "'");
  const name = stop.session && stop.session !== sessionId ? stop.session : jobName;
  const cwd = stop.cwd ?? job?.cwd;
  return { ...(name && { name }), ...(cwd && { cwd }) };
}

/** The newest stop that found this session. */
async function stopLogOf(sessionId: string): Promise<{ session?: string; cwd?: string } | undefined> {
  const log = await readFile(stopLogPath(), "utf8").catch(() => "");
  for (const line of log.split("\n").reverse()) {
    if (!line.includes(sessionId)) continue;
    try {
      const e = JSON.parse(line);
      // Older lines have no sessionId: the pages ask by it.
      if (e.session && (e.sessionId ?? e.asked) === sessionId) return e;
    } catch {
      // A line cut short by a crash.
    }
  }
  return undefined;
}
