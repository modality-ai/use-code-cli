import { stopTurn, unpauseSession, type LiveSession } from "./peer";
import { listPending, pauseTargetQueue, readTargetPause, resumeTargetQueue } from "./send-hold";
import { startHoldDrainer } from "./send-hold-spawn";
import { sessionLabel as label, type SessionInfo } from "./sessions";

/**
 * Pausing a session is two decisions that have to be one:
 *
 *  1. Stop the running turn (the stopTurn ladder: terminal Escape, the
 *     socket's interrupt frame, a priority-"now" abort, SIGSTOP last).
 *  2. Hold the target's send-hold queue.
 *
 * Without (2) the pause undoes itself: stopping the turn makes the session
 * read as idle, a drainer waiting for exactly that delivers the next queued
 * message, and a new turn starts seconds later. Worse at the SIGSTOP rung,
 * where delivery SIGCONTs the process first and thaws a session the user
 * deliberately froze. Both the `send-hold --pause` command and
 * `session --pause --turn` route through here so the two cannot drift.
 *
 * (2) goes up BEFORE (1), and comes back down if the stop failed. The stop is
 * not instant - the "now" rung waits seconds for the session to confirm it went
 * idle - and a drainer parked on exactly that idle reading would deliver during
 * the wait. Stopping first leaves that window open, which is the bug this
 * module exists to close.
 */

export interface PauseResult {
  success: boolean;
  message: string;
  data?: Record<string, unknown>;
}

export interface PauseTargetDeps {
  /** The stop ladder; injectable so tests can stub the wait. */
  stopTurn?: typeof stopTurn;
  pauseQueue?: typeof pauseTargetQueue;
  resumeQueue?: typeof resumeTargetQueue;
  readPause?: typeof readTargetPause;
  unpauseSession?: typeof unpauseSession;
  startDrainer?: typeof startHoldDrainer;
  /** How many messages are still queued; decides whether Resume needs a drainer. */
  pendingCount?: (targetPid: number) => Promise<number>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

/**
 * The "now" abort's wording: what survives, and whether it was seen to work.
 * The send alone proves nothing, and the abort is step-wise - never call it
 * cancelled or discarded when the work already done is kept.
 */
function nowMessage(s: SessionInfo, confirmed: boolean): string {
  const head = `Aborted the running response of session ${label(s)} (pid ${s.pid}) and asked it to stop. Work already done is kept; the rest of that response was not generated.`;
  const tool = `A tool call that is running finishes first.`;
  // Confirmation watches for idle. Measured: the follow-up stop instruction
  // usually produces a short confirming turn, so a confirmed stop is common -
  // but the session can also start new work, which is why unconfirmed is
  // reported as a caution rather than a failure.
  const tail = confirmed
    ? `The session confirmed it stopped and is idle.`
    : `The abort and the stop instruction were sent, but the session did not go idle within a few seconds - check its transcript before relying on it.`;
  return `${head} ${tool} ${tail}`;
}

/**
 * Stop the target's running turn and hold its queue.
 *
 * An idle target is not an error: there is no turn to stop, but holding the
 * queue is still the point - it keeps a queued message from starting one.
 */
export async function pauseTarget(s: SessionInfo, deps?: PauseTargetDeps): Promise<PauseResult> {
  if (!s.online) {
    return {
      success: false,
      message: `Session ${label(s)} is offline; nothing to pause. (Only active sessions can be paused.)`,
    };
  }
  const pauseQueue = deps?.pauseQueue ?? pauseTargetQueue;
  const resumeQueue = deps?.resumeQueue ?? resumeTargetQueue;
  const kill = deps?.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));

  // The gate first (see the module header): the stop can take seconds, and a
  // drainer must not deliver into that window. `frozen` is not known yet; the
  // SIGSTOP rung refreshes the marker below.
  await pauseQueue(s.pid, { frozen: false });

  // stopped is not on SessionInfo's live projection; a frozen process cannot
  // act on Escape, so it must be woken first (same as deliver does).
  const live = s as unknown as LiveSession & { stopped?: boolean };
  if (live.stopped) {
    try {
      kill(s.pid, "SIGCONT");
    } catch {
      // best-effort: the stopTurn outcome below reports what really happened
    }
  }

  let outcome: Awaited<ReturnType<typeof stopTurn>>;
  try {
    outcome = await (deps?.stopTurn ?? stopTurn)(live);
  } catch (err) {
    // The gate went up before the ladder ran, so a ladder that threw (rather
    // than reporting a failure) must not leave a pause nothing can clear.
    await resumeQueue(s.pid);
    throw err;
  }

  if (!outcome.stopped) {
    if (outcome.idle) {
      // There was no turn to stop, but holding the queue is still the point:
      // "pause this session" means nothing new starts.
      return {
        success: true,
        message: `No turn is running on session ${label(s)} (pid ${s.pid}); its queue is held, so nothing new will start until Resume.`,
        data: { pid: s.pid, name: label(s), stopped: false, idle: true, queueHeld: true },
      };
    }
    // Nothing was stopped and the turn is still running: a held queue would
    // claim a pause that does not exist, so the gate comes back down.
    await resumeQueue(s.pid);
    return {
      success: false,
      message: `Could not stop the turn of session ${label(s)} (pid ${s.pid}): ${outcome.reason}.`,
      data: { pid: s.pid, name: label(s), stopped: false, queueHeld: false },
    };
  }

  const frozen = outcome.via === "sigstop";
  // Refresh the marker only when the ladder fell through to SIGSTOP: `frozen`
  // is what Resume reads back to say the interrupted turn continues.
  if (frozen) await pauseQueue(s.pid, { frozen: true });

  const stopped =
    outcome.via === "terminal"
      ? `Stopped the running turn of session ${label(s)} (pid ${s.pid}) with Escape; the process keeps running and reads the next message.`
      : outcome.via === "interrupt"
        ? `Sent an interrupt to session ${label(s)} (pid ${s.pid}) over its messaging socket; the process keeps running.`
        : outcome.via === "now"
          ? nowMessage(s, outcome.confirmed)
          : `Froze session ${label(s)} (pid ${s.pid}) with SIGSTOP as a last resort: ${outcome.reason}.`;

  return {
    success: true,
    message: `${stopped} Its held messages stay queued until Resume.`,
    data: {
      pid: s.pid,
      name: label(s),
      stopped: true,
      via: outcome.via,
      frozen,
      queueHeld: true,
      ...(outcome.via === "now" && { confirmed: outcome.confirmed }),
    },
  };
}

/**
 * Release the target: wake a frozen process, drop the queue's gate, and hand
 * the queue back to a drainer so anything held during the pause flows again.
 *
 * SIGCONT goes first: if it fails the session is not really back, and the gate
 * must stay up rather than letting a drainer deliver into a frozen process.
 *
 * What Resume does NOT do is undo the stop. At the SIGSTOP rung the process was
 * frozen mid-turn, so SIGCONT puts that same turn back on the CPU - the one the
 * user asked to stop. It cannot be stopped on the way out either: SIGSTOP is
 * only reached once Escape, the interrupt frame and the stop message have all
 * failed, and thawing changes none of that. So the pause's `frozen` flag is read
 * back here and reported, and callers say which of the two resumes this was.
 */
export async function resumeTarget(s: SessionInfo, deps?: PauseTargetDeps): Promise<PauseResult> {
  const unpause = deps?.unpauseSession ?? unpauseSession;
  const resumeQueue = deps?.resumeQueue ?? resumeTargetQueue;
  const readPause = deps?.readPause ?? readTargetPause;
  const startDrainer = deps?.startDrainer ?? startHoldDrainer;
  const pendingCount = deps?.pendingCount ?? (async (pid: number) => (await listPending(pid)).length);

  // Read before releasing: the marker is what remembers that the stop ladder
  // had to freeze the process, and resumeQueue() deletes it.
  const pause = await readPause(s.pid);

  const woken = await unpause(s, deps?.kill ? { kill: deps.kill } : {});
  if (!woken.success) return woken;

  const wasPaused = await resumeQueue(s.pid);
  // Counted after the gate is down, so anything held during the pause is seen.
  // A later send needs no drainer from here: with the gate gone it takes the
  // ordinary path and starts its own.
  const pending = wasPaused ? await pendingCount(s.pid) : 0;
  // Best-effort by design (see startHoldDrainer): the messages are durable, so
  // a failed spawn only delays them until the next send or `send-hold --drain`.
  const drainerPid = pending > 0 ? startDrainer(s.pid) : undefined;

  const wasFrozen = pause?.frozen === true;
  const head = wasFrozen
    ? `Resumed session ${label(s)} (pid ${s.pid}); it was frozen mid-turn, so the turn that Pause could not stop continues from where it was.`
    : `Resumed session ${label(s)} (pid ${s.pid}).`;

  return {
    success: true,
    message: pending > 0 ? `${head} Held messages will be delivered one turn at a time.` : head,
    data: {
      ...(woken.data ?? {}),
      pid: s.pid,
      name: label(s),
      queueReleased: wasPaused,
      pending,
      wasFrozen,
      ...(drainerPid !== undefined && { drainerPid }),
    },
  };
}
