import { statSync, writeFileSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { deliver, liveSessions, type LiveSession } from "./peer";
import { claimNext, listPending, pruneTargetDir, readTargetHold, type HoldItem } from "./send-hold";
import { useCodeCliDir } from "./state-paths";

/**
 * The one process that drains a target's hold queue.
 *
 * It waits for the target to be idle, delivers the oldest queued message,
 * waits for that turn to finish, and only then delivers the next - so 1, 2, 3
 * arrive as three separate turns in order. A per-target drainer file makes the
 * drain single-owner (a second drainer exits); claimNext() in send-hold makes
 * each delivery single-shot even if two ever run.
 */

export interface DrainDeps {
  liveSessions?: () => Promise<LiveSession[]>;
  deliver?: typeof deliver;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  /**
   * How many consecutive idle polls count as "really idle". A session flips to
   * idle in the gap between turns (after one turn's hooks finish, before the
   * next message is picked up), so a single idle reading is not enough: a
   * message delivered in that gap folds into the next turn.
   */
  stableIdlePolls?: number;
  /** Max time to wait for the target to become idle before giving up this attempt. */
  idleTimeoutMs?: number;
  /** Max time to wait for one delivered turn to finish. */
  turnTimeoutMs?: number;
  /** The hold gate; injectable so tests can hold a queue without touching disk. */
  isHeld?: (targetPid: number) => Promise<boolean>;
  log?: (line: string) => void;
}

/** A drainer file older than this is broken even if its pid looks alive. */
const STALE_DRAINER_MS = 24 * 60 * 60 * 1000;

const DEFAULTS = {
  pollMs: 2000,
  stableIdlePolls: 2,
  // A busy target can stay busy for a long time. Give up this attempt (items
  // stay queued, a later send or drain retries) rather than waiting forever.
  idleTimeoutMs: 60 * 60 * 1000,
  turnTimeoutMs: 30 * 60 * 1000,
};

function drainerFile(pid: number): string {
  return join(useCodeCliDir(), "hold", String(pid), "drainer.json");
}

/** A live session list only contains online sessions; a turn is running when its status says so. */
function isTurnRunning(s: LiveSession | undefined): boolean {
  if (!s) return false;
  return s.status === "busy" || s.status === "waiting";
}

/**
 * Take ownership of draining a target, or report that someone else already
 * owns it. A drainer file left by a dead process is broken and taken over.
 * In-process drains are tracked too: two drainers in one process (tests,
 * library callers) must not both think they own the queue.
 */
const activeDrains = new Set<number>();

async function acquireDrainer(pid: number): Promise<boolean> {
  if (activeDrains.has(pid)) return false;
  const path = drainerFile(pid);
  for (;;) {
    try {
      // One synchronous create-with-content: an empty file between create and
      // write would read as stale to a second drainer and be broken.
      writeFileSync(path, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
      activeDrains.add(pid);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
      let stale = true;
      try {
        const owner = JSON.parse(await readFile(path, "utf8")) as { pid?: number; at?: number };
        stale = typeof owner.pid !== "number" || !isAlive(owner.pid) || (owner.pid === process.pid && !activeDrains.has(pid) && Date.now() - (owner.at ?? 0) > STALE_DRAINER_MS);
      } catch {
        // Unreadable: only stale when it is also old, never mid-write.
        try { stale = Date.now() - statSync(path).mtimeMs > STALE_DRAINER_MS; } catch { stale = true; }
      }
      if (!stale) return false;
      try { await unlink(path); } catch {}
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function releaseDrainer(pid: number): Promise<void> {
  activeDrains.delete(pid);
  try { await unlink(drainerFile(pid)); } catch {}
}

export interface DrainResult {
  targetPid: number;
  delivered: HoldItem[];
  remaining: number;
  outcome: "drained" | "already-draining" | "target-gone" | "idle-timeout" | "turn-timeout" | "empty" | "held";
}

/**
 * Drain one target's queue. Returns after the queue is empty, the target is
 * gone, or a timeout; queued items are never dropped on failure.
 */
export async function drainHoldQueue(targetPid: number, deps: DrainDeps = {}): Promise<DrainResult> {
  const sessionsFn = deps.liveSessions ?? liveSessions;
  const deliverFn = deps.deliver ?? deliver;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? DEFAULTS.pollMs;
  const stableIdlePolls = Math.max(1, deps.stableIdlePolls ?? DEFAULTS.stableIdlePolls);
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs;
  const turnTimeoutMs = deps.turnTimeoutMs ?? DEFAULTS.turnTimeoutMs;
  const isHeld = deps.isHeld ?? (async (pid: number) => !!(await readTargetHold(pid)));
  const log = deps.log ?? (() => {});

  const delivered: HoldItem[] = [];
  if ((await listPending(targetPid)).length === 0) {
    return { targetPid, delivered, remaining: 0, outcome: "empty" };
  }
  // Held: do not even claim the drainer slot. The interrupt that raised the
  // gate discards this queue and releases it within seconds, so exiting here is
  // cheaper than parking a poller for the idle timeout.
  if (await isHeld(targetPid)) {
    log(`[hold] target ${targetPid} is held, not delivering`);
    return { targetPid, delivered, remaining: (await listPending(targetPid)).length, outcome: "held" };
  }
  if (!(await acquireDrainer(targetPid))) {
    return { targetPid, delivered, remaining: (await listPending(targetPid)).length, outcome: "already-draining" };
  }

  let outcome: DrainResult["outcome"] = "drained";
  try {
    const find = async (): Promise<LiveSession | undefined> =>
      (await sessionsFn()).find((s) => s.pid === targetPid);
    // Resolve the target once up front so a target that is already gone is
    // reported as gone, not as an idle timeout.
    const initial = await find();
    if (!initial) {
      return { targetPid, delivered, remaining: (await listPending(targetPid)).length, outcome: "target-gone" };
    }

    // Resolves the session once it is stably idle (a single idle reading is a
    // gap between turns, see stableIdlePolls), undefined when it went away,
    // null on timeout, or "held" when the gate went up while waiting.
    const waitStableIdle = async (timeoutMs: number): Promise<LiveSession | undefined | null | "held"> => {
      const deadline = now() + timeoutMs;
      let streak = 0;
      for (;;) {
        // Checked before the status read: a session that was just stopped reads
        // as idle, and that idle reading is exactly what the gate must not use.
        if (await isHeld(targetPid)) return "held";
        const s = await find();
        streak = s && !isTurnRunning(s) ? streak + 1 : 0;
        if (streak >= stableIdlePolls) return s;
        if (now() >= deadline) return null;
        await sleep(pollMs);
      }
    };

    for (;;) {
      const idle = await waitStableIdle(idleTimeoutMs);
      if (idle === "held") { outcome = "held"; break; }
      if (idle === null) { outcome = "idle-timeout"; break; }
      if (idle === undefined) { outcome = "target-gone"; break; }
      log(`[hold] target ${targetPid} is idle, delivering`);

      const claim = await claimNext(targetPid);
      if (!claim.claimed) {
        if (claim.reason === "empty") break;
        continue;
      }
      // The queue is keyed by pid: a pid reused by another session would deliver
      // this message to a stranger. Keep it queued instead of guessing.
      if (claim.item.targetSessionId && idle.sessionId !== claim.item.targetSessionId) {
        await claim.finish({ delivered: false, error: `pid ${targetPid} now belongs to session ${idle.sessionId}, not ${claim.item.targetSessionId}` });
        log(`[hold] ${claim.item.id} kept: target identity changed under pid ${targetPid}`);
        outcome = "target-gone";
        break;
      }
      try {
        await deliverFn(idle, claim.item.body, claim.item.id, {
          sender: claim.item.sender ?? null,
        });
        await claim.finish({ delivered: true });
        delivered.push(claim.item);
        log(`[hold] delivered ${claim.item.id} (seq ${claim.item.seq})`);
      } catch (err) {
        const error = (err as Error)?.message ?? String(err);
        await claim.finish({ delivered: false, error });
        log(`[hold] delivery of ${claim.item.id} failed: ${error}`);
        continue;
      }

      // The delivered message starts a turn: wait for it to finish (and for
      // the idle reading to hold) so the next message is a NEW turn instead of
      // folding into this one.
      const finished = await waitStableIdle(turnTimeoutMs);
      if (finished === "held") { outcome = "held"; break; }
      if (finished === null) { outcome = "turn-timeout"; break; }
    }
  } finally {
    await releaseDrainer(targetPid);
    // Outside the lock, after drainer.json is gone: a fully drained target
    // would otherwise keep an empty <pid>/claimed/ forever.
    await pruneTargetDir(targetPid);
  }
  return { targetPid, delivered, remaining: (await listPending(targetPid)).length, outcome };
}
