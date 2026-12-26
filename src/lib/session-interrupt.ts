import { stopTurn, type LiveSession } from "./peer";
import { discardPending, holdTargetQueue, listPending, pruneTargetDir, releaseTargetQueue } from "./send-hold";
import { startHoldDrainer } from "./send-hold-spawn";
import { sessionLabel as label, type SessionInfo } from "./sessions";

/**
 * Interrupting a session: the Escape semantics of claude-code-cli. The running
 * turn ends, the session is left idle, and the next message the user submits is
 * simply the next turn. Nothing is left in a state that has to be undone, and
 * nothing in this codebase resumes anything - that was the confusing part, so it
 * is gone on purpose.
 *
 * It is three steps that have to be one:
 *
 *  1. Hold the target's send-hold queue.
 *  2. Stop the running turn (the stopTurn ladder: terminal Escape, the socket's
 *     interrupt frame, a priority-"now" soft stop, SIGSTOP + one more soft stop
 *     through the freeze, last).
 *  3. Discard the queue and release the hold.
 *
 * (1) goes BEFORE (2) and is only released in (3). Stopping the turn makes the
 * session read as idle, and a drainer waiting on exactly that reading would
 * deliver the next queued message into the seconds the stop takes - the "now"
 * rung alone waits seconds for the session to confirm it went idle. Stopping
 * first leaves that window open, which is the bug stopAndGate() exists to
 * close. Discarding inside the hold closes the other half: a message delivered
 * between the discard and the release would become the turn the user had just
 * interrupted to replace.
 *
 * The queue is discarded rather than kept because an interrupt's whole promise
 * is that what you send next is what runs next. A message typed ahead while the
 * session was busy would otherwise be delivered the instant the stop lands.
 * Those are the user's own messages, so their count and ids are reported, never
 * dropped in silence.
 */

export interface InterruptResult {
  success: boolean;
  message: string;
  data?: Record<string, unknown>;
}

export interface InterruptDeps {
  /** The stop ladder; injectable so tests can stub the wait. */
  stopTurn?: typeof stopTurn;
  holdQueue?: typeof holdTargetQueue;
  releaseQueue?: typeof releaseTargetQueue;
  /** Throws the queue away; what makes an interrupt leave the session idle. */
  discardQueue?: typeof discardPending;
  listPending?: typeof listPending;
  /** Drops the target's hold directory when the interrupt left it empty. */
  pruneQueueDir?: typeof pruneTargetDir;
  startDrainer?: typeof startHoldDrainer;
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

/** The rungs the ladder can report a successful stop from. */
type StopVia = Extract<Awaited<ReturnType<typeof stopTurn>>, { stopped: true }>["via"];

/**
 * The stop itself, with the queue held for its duration (see the module
 * header). `head` describes what the stop did and stops there; what happens to
 * the queue afterwards is interruptTarget's half.
 */
type GatedStop =
  /** Nothing was stopped. `result` is the whole answer and the hold is already down. */
  | { ok: false; result: InterruptResult }
  /** No turn was running. The hold is up and the queue untouched. */
  | { ok: true; stopped: false }
  /** The turn was stopped. `frozen` means the ladder had to leave it SIGSTOP'd. */
  | { ok: true; stopped: true; via: StopVia; frozen: boolean; confirmed?: boolean; head: string };

async function stopAndGate(s: SessionInfo, deps?: InterruptDeps): Promise<GatedStop> {
  if (!s.online) {
    return {
      ok: false,
      result: {
        success: false,
        message: `Session ${label(s)} is offline; nothing to interrupt. (Only active sessions can be interrupted.)`,
      },
    };
  }
  const holdQueue = deps?.holdQueue ?? holdTargetQueue;
  const releaseQueue = deps?.releaseQueue ?? releaseTargetQueue;
  const kill = deps?.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));

  // The hold first (see the module header): the stop can take seconds, and a
  // drainer must not deliver into that window.
  await holdQueue(s.pid);

  // A frozen process cannot act on Escape, so it must be woken first (same as
  // deliver does). SessionInfo already carries `stopped` and every field
  // stopTurn reads, so it is handed over as-is.
  const live: LiveSession = s;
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
    // The hold went up before the ladder ran, so a ladder that threw (rather
    // than reporting a failure) must not leave a hold nothing can clear.
    await releaseQueue(s.pid);
    throw err;
  }

  if (!outcome.stopped) {
    // There was no turn to stop. Not an error: the queue still has to be
    // cleared, or a message held from earlier becomes the next turn.
    if (outcome.idle) return { ok: true, stopped: false };
    // Nothing was stopped and the turn is still running. The hold comes back
    // down and the queue is kept: throwing messages away would destroy them and
    // change nothing about the turn the user wanted stopped.
    await releaseQueue(s.pid);
    return {
      ok: false,
      result: {
        success: false,
        message: `Could not stop the turn of session ${label(s)} (pid ${s.pid}): ${outcome.reason}.`,
        data: { pid: s.pid, name: label(s), stopped: false },
      },
    };
  }

  const head =
    outcome.via === "terminal"
      ? outcome.confirmed
        ? `Stopped the running turn of session ${label(s)} (pid ${s.pid}) with Escape; the process keeps running and reads the next message.`
        : `Sent Escape to session ${label(s)} (pid ${s.pid}), but its state could not be read to confirm the turn ended - check its transcript before relying on it.`
      : outcome.via === "interrupt"
        ? `Sent an interrupt to session ${label(s)} (pid ${s.pid}) over its messaging socket; the process keeps running.`
        : outcome.via === "now"
          ? nowMessage(s, outcome.confirmed)
          : `Froze session ${label(s)} (pid ${s.pid}) with SIGSTOP as a last resort: ${outcome.reason}.`;

  return {
    ok: true,
    stopped: true,
    via: outcome.via,
    frozen: outcome.via === "sigstop",
    head,
    ...((outcome.via === "now" || outcome.via === "terminal") && { confirmed: outcome.confirmed }),
  };
}

/**
 * Interrupt the target: stop its running turn, throw its queue away, and leave
 * nothing held - so the session is idle and the next message sent to it is the
 * next turn.
 *
 * A session the ladder had to leave frozen is still released here, and that is
 * deliberate: with nothing left in this codebase that resumes anything, a
 * hold kept over a frozen process would block every message forever. Releasing
 * it means the next message is delivered, and delivery SIGCONTs a stopped
 * session - so sending is what thaws it. The frozen turn resumes alongside that
 * message, which is why the caller is told the process was frozen.
 */
export async function interruptTarget(s: SessionInfo, deps?: InterruptDeps): Promise<InterruptResult> {
  const gated = await stopAndGate(s, deps);
  if (!gated.ok) return gated.result;

  // The release sits in a finally for the same reason stopAndGate guards the
  // ladder: a discard that throws must not leave the gate up. Nothing resumes
  // anything, and the recovery this codebase names for a stuck gate is another
  // interrupt - which reaches this same discard and would fail the same way,
  // so the queue would stay held with nothing able to release it.
  let discardedIds: string[] = [];
  try {
    discardedIds = (await (deps?.discardQueue ?? discardPending)(s.pid)).map((item) => item.id);
  } finally {
    await (deps?.releaseQueue ?? releaseTargetQueue)(s.pid);
  }
  // The discard ran under the lock with the gate up, so it could not remove
  // the directory; with both gone, an empty one is dropped here.
  await (deps?.pruneQueueDir ?? pruneTargetDir)(s.pid);
  // A send that landed between the discard and the release was queued with no
  // drainer (reply-send starts none for a held target), and nothing else would
  // ever start one: without this it sits on disk until some later send.
  if ((await (deps?.listPending ?? listPending)(s.pid)).length > 0) {
    (deps?.startDrainer ?? startHoldDrainer)(s.pid);
  }

  const discarded = discardedIds.length;
  const frozen = gated.stopped && gated.frozen;
  const dropped = discarded === 0 ? "" : ` Discarded ${discarded} queued message${discarded === 1 ? "" : "s"}.`;
  const head = gated.stopped ? gated.head : `No turn is running on session ${label(s)} (pid ${s.pid}).`;
  const tail = frozen
    ? `The next message sent to it thaws it on delivery, and the frozen turn continues alongside that message.`
    : `Nothing is held: the next message sent starts a new turn.`;

  return {
    success: true,
    message: `${head}${dropped} ${tail}`,
    data: {
      pid: s.pid,
      name: label(s),
      stopped: gated.stopped,
      frozen,
      discarded,
      discardedIds,
      ...(gated.stopped
        ? { via: gated.via, ...(gated.confirmed !== undefined && { confirmed: gated.confirmed }) }
        : { idle: true }),
    },
  };
}
