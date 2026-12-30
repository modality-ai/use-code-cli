import { stopTurn, type LiveSession } from "./peer";
import { oneLine } from "./output/format";
import { stopForegroundCommands, type StoppedCommand } from "./session-shells";
import { discardPending, holdTargetQueue, listPending, pruneTargetDir, releaseTargetQueue } from "./send-hold";
import { startHoldDrainer } from "./send-hold-spawn";
import { sessionLabel as label, type SessionInfo } from "./sessions";

/**
 * REASON: The queue is held before the stop because a stopping session reads as idle, and a drainer
 * would deliver the next queued message into it. The queue is discarded so that the user's next
 * message is the next turn.
 */

export interface InterruptResult {
  success: boolean;
  message: string;
  data?: Record<string, unknown>;
}

export interface InterruptDeps {
  stopTurn?: typeof stopTurn;
  holdQueue?: typeof holdTargetQueue;
  releaseQueue?: typeof releaseTargetQueue;
  discardQueue?: typeof discardPending;
  listPending?: typeof listPending;
  pruneQueueDir?: typeof pruneTargetDir;
  startDrainer?: typeof startHoldDrainer;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** INFO: Resolves to the commands that were really stopped. */
  stopForeground?: typeof stopForegroundCommands;
}

/**
 * REASON: The wording never says cancelled or discarded, because a "now" abort keeps the work already
 * done, and sending it does not prove that the turn stopped.
 */
function nowMessage(s: SessionInfo, confirmed: boolean, commandEnded: boolean): string {
  const head = `Aborted the running response of session ${label(s)} (pid ${s.pid}) and asked it to stop. Work already done is kept; the rest of that response was not generated.`;
  // REASON: The caution stays after a command was ended, because another one can still run: a stop is
  // refused when the command cannot be identified for certain.
  const tool = ` ${commandEnded ? "Any other" : "A"} tool call that is running finishes first.`;
  // REASON: An unconfirmed stop is a caution, not a failure, because the session can answer the stop
  // instruction with a short turn or start new work before it reads as idle.
  const tail = confirmed
    ? `The session confirmed it stopped and is idle.`
    : `The abort and the stop instruction were sent, but the session did not go idle within a few seconds - check its transcript before relying on it.`;
  return `${head}${tool} ${tail}`;
}

/** INFO: Ends with a space, so that it can go before another sentence; empty when no command was stopped. */
function endedText(commands: StoppedCommand[]): string {
  if (commands.length === 0) return "";
  return `Stopped the running command${commands.length === 1 ? "" : "s"}: ${commands.map((c) => oneLine(c.command, 100)).join("; ")}. `;
}

type StopVia = Extract<Awaited<ReturnType<typeof stopTurn>>, { stopped: true }>["via"];

/** INFO: `head` describes only the stop. interruptTarget adds what happened to the queue. */
type GatedStop =
  /** INFO: `result` is the whole answer, and the hold is already released. */
  | { ok: false; result: InterruptResult }
  /** INFO: No turn was running. The hold is still up and the queue is untouched. */
  | { ok: true; stopped: false; commands: StoppedCommand[] }
  /** INFO: `frozen` means that the process was left in SIGSTOP. The hold is still up. */
  | { ok: true; stopped: true; via: StopVia; frozen: boolean; confirmed?: boolean; head: string; commands: StoppedCommand[] };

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

  // REASON: The stop can take seconds, and a drainer must not deliver a queued message during it.
  await holdQueue(s.pid);

  // REASON: A process in SIGSTOP cannot act on Escape, so it is woken before the stop.
  const live: LiveSession = s;
  if (live.stopped) {
    try {
      kill(s.pid, "SIGCONT");
    } catch {
      // REASON: A failed SIGCONT is ignored because the stopTurn outcome reports what really happened.
    }
  }

  let outcome: Awaited<ReturnType<typeof stopTurn>>;
  let commands: StoppedCommand[] = [];
  // REASON: stopTurn decides whether the commands must end, because Escape and an interrupt frame end
  // them on their own.
  const stopForeground = async () => {
    commands = await (deps?.stopForeground ?? stopForegroundCommands)(s);
  };
  try {
    outcome = await (deps?.stopTurn ?? stopTurn)(live, { stopForeground });
  } catch (err) {
    // REASON: Nothing else would release the hold after a throw, so it is released here.
    await releaseQueue(s.pid);
    throw err;
  }

  if (!outcome.stopped) {
    // REASON: No running turn is not an error: the queue must still be cleared, or a held message
    // becomes the next turn.
    if (outcome.idle) return { ok: true, stopped: false, commands };
    // REASON: The turn still runs, so the queue is kept: discarding it would lose the user's messages
    // and stop nothing.
    await releaseQueue(s.pid);
    return {
      ok: false,
      result: {
        success: false,
        message: `${endedText(commands)}Could not stop the turn of session ${label(s)} (pid ${s.pid}): ${outcome.reason}.`,
        data: { pid: s.pid, name: label(s), stopped: false, ...(commands.length > 0 && { commands }) },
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
          ? nowMessage(s, outcome.confirmed, commands.length > 0)
          : `Froze session ${label(s)} (pid ${s.pid}) with SIGSTOP as a last resort: ${outcome.reason}.`;

  return {
    ok: true,
    stopped: true,
    via: outcome.via,
    frozen: outcome.via === "sigstop",
    head,
    commands,
    ...((outcome.via === "now" || outcome.via === "terminal") && { confirmed: outcome.confirmed }),
  };
}

/**
 * REASON: The hold is released even when the process is left in SIGSTOP, because delivering the next
 * message sends SIGCONT. A hold kept over a frozen process would block every message forever.
 */
export async function interruptTarget(s: SessionInfo, deps?: InterruptDeps): Promise<InterruptResult> {
  const gated = await stopAndGate(s, deps);
  if (!gated.ok) return gated.result;

  // REASON: The release is in a finally because the only recovery for a stuck hold is another
  // interrupt, which would fail at the same discard.
  let discardedIds: string[] = [];
  try {
    discardedIds = (await (deps?.discardQueue ?? discardPending)(s.pid)).map((item) => item.id);
  } finally {
    await (deps?.releaseQueue ?? releaseTargetQueue)(s.pid);
  }
  // REASON: The discard cannot remove the directory while the hold is up, so an empty one is removed
  // after the release.
  await (deps?.pruneQueueDir ?? pruneTargetDir)(s.pid);
  // REASON: A message sent between the discard and the release was queued without a drainer, and
  // nothing else would start one.
  if ((await (deps?.listPending ?? listPending)(s.pid)).length > 0) {
    (deps?.startDrainer ?? startHoldDrainer)(s.pid);
  }

  const discarded = discardedIds.length;
  const frozen = gated.stopped && gated.frozen;
  const dropped = discarded === 0 ? "" : ` Discarded ${discarded} queued message${discarded === 1 ? "" : "s"}.`;
  const head = endedText(gated.commands) + (gated.stopped ? gated.head : `No turn is running on session ${label(s)} (pid ${s.pid}).`);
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
      ...(gated.commands.length > 0 && { commands: gated.commands }),
      ...(gated.stopped
        ? { via: gated.via, ...(gated.confirmed !== undefined && { confirmed: gated.confirmed }) }
        : { idle: true }),
    },
  };
}
