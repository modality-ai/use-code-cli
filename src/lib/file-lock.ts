import { mkdirSync, statSync } from "node:fs";
import { open, stat, unlink } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export interface LockOptions {
  timeoutMs?: number;
  staleMs?: number;
  retryMs?: number;
}

const DEFAULTS = { timeoutMs: 2000, staleMs: 5000, retryMs: 25 };

/** How many times ensureDir creates a directory that a concurrent rmdir keeps removing. */
const MKDIR_ATTEMPTS = 5;

/**
 * Create `dir` (and its parents) for a lock file.
 *
 * A recursive mkdir racing an rmdir of the same directory (send-hold's
 * pruneTargetDir) can throw EEXIST: the directory existed at mkdir, then was
 * gone when the call checked that it is a directory. EEXIST on a path that is
 * a directory now is the goal reached; if it is gone again, create it again,
 * a bounded number of times. Any other error (or EEXIST for a file in the
 * way) is real. Exported with an injectable mkdir for tests.
 */
export function ensureDir(dir: string, mkdir: (dir: string) => void = (d) => void mkdirSync(d, { recursive: true })): void {
  for (let attempt = 1; ; attempt++) {
    try {
      mkdir(dir);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
      if (attempt >= MKDIR_ATTEMPTS) throw err;
    }
  }
}

/** Per lock file: settles when the last in-process holder or waiter is done. */
const inProcessTails = new Map<string, Promise<void>>();

function lockTimeout(lockFile: string): Error {
  return new Error(`Timed out waiting for the state lock (${lockFile})`);
}

/** Wait for `turn`, or throw the lock timeout at `deadline`. */
async function waitForTurn(turn: Promise<void>, deadline: number, lockFile: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(lockTimeout(lockFile)), Math.max(0, deadline - Date.now()));
  });
  try {
    await Promise.race([turn, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run `fn` while holding an exclusive file lock. Uses atomic `open(..., "wx")`
 * creation; a lock left by a crashed process is broken after `staleMs`.
 *
 * Callers in this process queue behind each other first, so they take turns
 * as soon as the holder is done instead of polling the file every `retryMs`.
 * The file lock still guards against other processes.
 */
export async function withLock<T>(
  lockFile: string,
  fn: () => T | Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const { timeoutMs, staleMs, retryMs } = { ...DEFAULTS, ...opts };
  const deadline = Date.now() + timeoutMs;
  const previous = inProcessTails.get(lockFile) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((resolve) => { done = resolve; });
  // The next caller waits for both: a caller that times out here must not let
  // it in while `previous` still holds the lock.
  const tail = previous.then(() => mine);
  inProcessTails.set(lockFile, tail);
  try {
    await waitForTurn(previous, deadline, lockFile);
    return await withFileLock(lockFile, fn, deadline, staleMs, retryMs);
  } finally {
    done();
    if (inProcessTails.get(lockFile) === tail) inProcessTails.delete(lockFile);
  }
}

async function withFileLock<T>(
  lockFile: string,
  fn: () => T | Promise<T>,
  deadline: number,
  staleMs: number,
  retryMs: number,
): Promise<T> {
  const dir = lockFile.slice(0, lockFile.lastIndexOf("/"));
  // The directory can still vanish before the open below (ENOENT, or EINVAL
  // on macOS); a caller that prunes it retries that (send-hold withTargetLock).
  if (dir) ensureDir(dir);

  for (;;) {
    try {
      const handle = await open(lockFile, "wx");
      await handle.writeFile(String(process.pid));
      await handle.close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let stale = false;
      try {
        stale = Date.now() - (await stat(lockFile)).mtimeMs > staleMs;
      } catch {
        stale = false;
      }
      if (stale) {
        try { await unlink(lockFile); } catch {}
        continue;
      }
      if (Date.now() >= deadline) {
        throw lockTimeout(lockFile);
      }
      await sleep(retryMs);
    }
  }

  try {
    return await fn();
  } finally {
    try { await unlink(lockFile); } catch {}
  }
}
