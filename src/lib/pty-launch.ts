import { parentPid } from "./process-info";
import { listJobs } from "./pty";

/** The subset of a pty job record the matching needs. */
interface PtyJobLike {
  pid?: number;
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
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const parent = deps.parentPid ?? parentPid;
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const liveJobPids = new Set(
    jobs
      .filter((j) => typeof j.pid === "number" && j.pid > 0 && isAlive(j.pid))
      .map((j) => j.pid as number),
  );
  if (liveJobPids.size === 0) return false;

  let current = pid;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH && current > 0; depth++) {
    if (liveJobPids.has(current)) return true;
    const next = parent(current);
    if (!next || next === current) return false;
    current = next;
  }
  return false;
}

/** Reads the pty job list and matches the session pid against it. */
export async function isPtyLaunched(
  pid: number | null | undefined,
  deps: Partial<PtyLaunchDeps> = {},
): Promise<boolean> {
  if (!pid) return false;
  const readJobs = deps.listJobs ?? listJobs;
  try {
    const jobs = await readJobs();
    return matchPtyJob(pid, jobs, deps);
  } catch {
    // The pty state is best-effort: never break the session payload over it.
    return false;
  }
}
