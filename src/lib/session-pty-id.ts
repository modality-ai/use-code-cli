import { parentPid } from "./process-info";
import { listJobs } from "./pty";
import { resolveOneSession } from "./session-candidates";
import { readSessions, type SessionInfo } from "./sessions";

/*
 * Links a Claude session to the pty job it runs in. There is no stored
 * sessionId -> jobId mapping: the session's pid is matched against the live pty
 * job pids by walking up its process ancestors.
 */

/** The subset of a pty job record the matching needs. */
interface PtyJobLike {
  pid?: number;
  jobId?: string;
}

/** The pty job a session's process tree belongs to. */
export interface PtyLaunchMatch {
  /** The job's recorded pid (the shell the command runs under). */
  pid: number;
  /** The job id `use-code-cli ps` lists, when the record carries one. */
  jobId?: string;
}

interface PtyLaunchDeps {
  listJobs: () => Promise<PtyJobLike[]>;
  parentPid?: (pid: number) => number | undefined;
  isAlive?: (pid: number) => boolean;
}

/** Cap on the ancestor walk (the pty shell -> claude chain is short). */
const MAX_ANCESTOR_DEPTH = 8;

function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `pid` belongs to a live pty job: either the job's own pid or one of
 * its descendants (a pty job runs the command under `bash -lic`, so the Claude
 * process is a child of the recorded pid, not the recorded pid itself).
 *
 * Ancestor matching is preferred over "descendant of a job pid" so that an
 * unrelated process started from a terminal that is itself a pty job is not
 * misclassified: only the chain upward from the session is followed.
 */
export function matchPtyJob(
  pid: number,
  jobs: PtyJobLike[],
  deps: { parentPid?: (pid: number) => number | undefined; isAlive?: (pid: number) => boolean } = {},
): boolean {
  return findPtyJob(pid, jobs, deps) !== undefined;
}

/**
 * The pty job whose pid is `pid` or one of its ancestors, or undefined. Same
 * ancestor walk as matchPtyJob, but keeps the record so callers can report the
 * job id instead of a bare "was launched from a terminal" flag.
 */
export function findPtyJob(
  pid: number,
  jobs: PtyJobLike[],
  deps: { parentPid?: (pid: number) => number | undefined; isAlive?: (pid: number) => boolean } = {},
): PtyLaunchMatch | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const parent = deps.parentPid ?? parentPid;
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const liveJobByPid = new Map<number, PtyJobLike>();
  for (const job of jobs) {
    if (
      typeof job.pid === "number" &&
      job.pid > 0 &&
      isAlive(job.pid) &&
      !liveJobByPid.has(job.pid)
    ) {
      liveJobByPid.set(job.pid, job);
    }
  }
  if (liveJobByPid.size === 0) return undefined;

  let current = pid;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH && current > 0; depth++) {
    const job = liveJobByPid.get(current);
    if (job) {
      return {
        pid: job.pid as number,
        ...(typeof job.jobId === "string" && job.jobId ? { jobId: job.jobId } : {}),
      };
    }
    const next = parent(current);
    if (!next || next === current) return undefined;
    current = next;
  }
  return undefined;
}

/** Reads the pty job list and matches the session pid against it. */
export async function isPtyLaunched(
  pid: number | null | undefined,
  deps: Partial<PtyLaunchDeps> = {},
): Promise<boolean> {
  return (await findPtyLaunch(pid, deps)) !== undefined;
}

/**
 * Like isPtyLaunched, but reports which pty job the session belongs to (pid +
 * job id) so a caller can show the process id instead of only a badge.
 */
export async function findPtyLaunch(
  pid: number | null | undefined,
  deps: Partial<PtyLaunchDeps> = {},
): Promise<PtyLaunchMatch | undefined> {
  if (!pid) return undefined;
  const readJobs = deps.listJobs ?? listJobs;
  try {
    const jobs = await readJobs();
    return findPtyJob(pid, jobs, deps);
  } catch {
    // The pty state is best-effort: never break the session payload over it.
    return undefined;
  }
}

interface PtySessionDeps {
  readSessions: (all: boolean) => Promise<SessionInfo[]>;
  resolveOffline: (target: string) => Promise<SessionInfo | undefined>;
  findPtyLaunch: (pid: number | null | undefined) => Promise<PtyLaunchMatch | undefined>;
}

/** One session and, when it runs inside a live pty job, that job. */
export type PtySessionResolution = { session: SessionInfo; pty?: PtyLaunchMatch } | { error: string };

/**
 * Resolves `target` (name, sessionId or pid, the same handles `use-code-cli
 * session` accepts) to exactly one session, then matches an online session's
 * pid against the pty jobs. Never throws: a failed session read comes back as
 * `{ error }`, and a failed pty lookup returns the session without `pty`.
 */
export async function findPtyLaunchForSession(
  target: string,
  deps: Partial<PtySessionDeps> = {},
): Promise<PtySessionResolution> {
  let session: SessionInfo;
  try {
    const resolved = await resolveOneSession(target, deps.readSessions ?? readSessions, {
      resolveOffline: deps.resolveOffline,
    });
    if ("error" in resolved) return resolved;
    session = resolved.session;
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  if (!session.online) return { session };
  try {
    const pty = await (deps.findPtyLaunch ?? findPtyLaunch)(session.pid);
    return pty ? { session, pty } : { session };
  } catch {
    // The pty state is best-effort: the session alone is still an answer.
    return { session };
  }
}
