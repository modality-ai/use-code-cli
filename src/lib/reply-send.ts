import { randomUUID } from "node:crypto";
import {
  currentSession,
  deliver,
  liveSessions,
  type LiveSession,
  type MessagePriority,
  type SenderIdentity,
} from "./peer";
import { appendReplyInstruction, hasReplyInstruction, isAutoReply } from "./reply";
import { cleanRepliesForSender, findReply, recordReply } from "./stores/reply-store";
import { enqueueHold, readTargetHold, type HoldItem } from "./send-hold";
import { startHoldDrainer } from "./send-hold-spawn";
import { processId, sessionLabel as label } from "./sessions";

type ReplyHint =
  | "appended"
  | "already-present"
  | "auto-reply"
  | "disabled"
  | "skipped-no-sender";

interface SendWithReplyArgs {
  session: LiveSession;
  message: string;
  /** Live sessions for finding the sender; fetched when omitted. */
  sessions?: LiveSession[];
  oneWay?: boolean;
  inReplyTo?: string;
  force?: boolean;
  /**
   * Queue priority on the receiver, for callers that act on an explicit user
   * intent to preempt (Interrupt: "now" aborts the running turn, and the message
   * becomes the next one). Defaults to "next": an ordinary send never
   * interrupts, because aborting can discard the turn's queued work.
   */
  priority?: MessagePriority;
  /** Internal web-chat hooks; never set from a CLI option (see WebSendInternal). */
  internal?: WebSendInternal;
  /** Injectable dependencies for testing. */
  deps?: SendWithReplyDeps;
}

/**
 * Only the web chat route passes these, in process. No command schema carries
 * them, so `talk`, `talk-hero` and agents cannot set a message's id or note.
 */
export interface WebSendInternal {
  /** The msg_id to send under (the page's send id) instead of a fresh one. */
  msgId?: string;
  /** What to type when the message has to wait in the queue (see HoldItem). */
  terminalText?: string;
  /**
   * Runs once the target and id are fixed, right before the message is
   * delivered or queued (`held`). A throw is ignored: the message still goes out.
   */
  beforeSend?: (session: LiveSession, msgId: string, held: boolean) => Promise<void>;
}

export interface SendWithReplyDeps {
  findReply?: (inReplyTo: string, targetSessionId: string) => Promise<{ at: number; msgId: string } | undefined>;
  recordReply?: (record: { inReplyTo: string; targetSessionId: string; msgId: string; at: number }) => Promise<void>;
  cleanRepliesForSender?: (senderSessionId: string) => Promise<number>;
  currentSession?: (sessions?: LiveSession[]) => Promise<LiveSession | undefined>;
  liveSessions?: () => Promise<LiveSession[]>;
  deliver?: (
    session: LiveSession,
    body: string,
    msgId?: string,
    deps?: {
      kill?: (pid: number, signal: NodeJS.Signals) => void;
      sender?: SenderIdentity | null;
      priority?: MessagePriority;
    },
  ) => Promise<string>;
  label?: (session: LiveSession) => string;
  /** Hold-queue hooks; the real ones are used unless a test injects its own. */
  enqueueHold?: (input: Parameters<typeof enqueueHold>[0]) => Promise<HoldItem>;
  startHoldDrainer?: (targetPid: number) => number | undefined;
  readTargetHold?: typeof readTargetHold;
}

/**
 * Deliver the message with the shared reply protocol: append the reply
 * instruction unless --one-way, the sender is unknown, or the text already
 * carries one; then record --in-reply-to in the ledger so the same session
 * cannot answer twice. One inbound message, one answer.
 *
 * The send path never interrupts the target and never lets a busy turn
 * swallow the message. When the target is busy (or waiting), the message is
 * held in a durable sender-side queue and a detached drainer delivers it once
 * the session is idle, so it gets a turn of its own and an answer, in order
 * with the messages before it. A target mid-interrupt is held for the same
 * reason even though it reads idle: stopping its turn is exactly what made it
 * read that way, so delivering would restart the session the stop is still
 * landing on (and SIGCONT a frozen one). An idle target with no gate is
 * delivered to directly.
 * Interrupting would be worse on both counts: it discards the turn's queued
 * work, and in Claude Code 2.1.332 the messaging socket does not serve
 * control_request frames, so it is a no-op anyway.
 */
export async function sendWithReply({
  session,
  message,
  sessions,
  oneWay,
  inReplyTo,
  force,
  priority,
  internal,
  deps,
}: SendWithReplyArgs) {
  const findReplyFn = deps?.findReply ?? findReply;
  const recordReplyFn = deps?.recordReply ?? recordReply;
  const cleanRepliesForSenderFn = deps?.cleanRepliesForSender ?? cleanRepliesForSender;
  const currentSessionFn = deps?.currentSession ?? currentSession;
  const liveSessionsFn = deps?.liveSessions ?? liveSessions;
  const deliverFn = deps?.deliver ?? deliver;
  const enqueueHoldFn = deps?.enqueueHold ?? enqueueHold;
  const startHoldDrainerFn = deps?.startHoldDrainer ?? startHoldDrainer;
  const readTargetHoldFn = deps?.readTargetHold ?? readTargetHold;
  const labelFn = deps?.label ?? label;

  if (inReplyTo && !force) {
    const previous = await findReplyFn(inReplyTo, session.sessionId);
    if (previous) {
      return {
        success: false,
        message: `Already replied to msg_id=${inReplyTo} for ${labelFn(session)} at ${new Date(previous.at).toISOString()} (msg_id=${previous.msgId}). Pass --force to send again.`,
      };
    }
  }

  const sender = await currentSessionFn(sessions ?? (await liveSessionsFn()));
  const senderName = sender ? labelFn(sender) : undefined;
  if (sender) {
    try { await cleanRepliesForSenderFn(sender.sessionId); } catch {}
  }

  let replyHint: ReplyHint;
  if (oneWay) {
    replyHint = "disabled";
  } else if (!senderName) {
    replyHint = "skipped-no-sender";
  } else if (hasReplyInstruction(message)) {
    replyHint = "already-present";
  } else if (isAutoReply(message)) {
    replyHint = "auto-reply";
  } else {
    replyHint = "appended";
  }

  const msgId = internal?.msgId ?? randomUUID();
  const body =
    replyHint === "appended"
      ? appendReplyInstruction(message, senderName!, { msgId, inReplyTo })
      : message;

  // Never interrupt here: see the doc comment. A mid-turn message would be
  // absorbed by the running turn, so a busy target gets it held instead.

  // Attribute the message to the sending session so receivers display the
  // right name and route replies back to it. Without a socket deliver cannot
  // address the envelope, so leave it undefined and let env fallback apply.
  const senderIdentity: SenderIdentity | undefined = sender?.messagingSocketPath
    ? { socketPath: sender.messagingSocketPath, sessionId: sender.sessionId, name: senderName }
    : undefined;

  const notes: string[] = [];
  const targetBusy = session.status === "busy" || session.status === "waiting";
  // A target mid-interrupt reads idle, so the status alone would send this
  // straight into the session the stop is still landing on. The gate is the
  // second reason to hold, and it also keeps this message behind the ones
  // already queued.
  const targetHeld = targetBusy ? false : (await readTargetHoldFn(session.pid)) !== undefined;
  let held: HoldItem | undefined;
  if (internal?.beforeSend) {
    try {
      await internal.beforeSend(session, msgId, targetBusy || targetHeld);
    } catch {
      // Only the label depends on it: the message is sent either way.
    }
  }
  if (targetBusy || targetHeld) {
    // A busy turn folds a queued message into itself (the CLI logs
    // absorbed_mid_turn) and may never answer it: hold it until the session is
    // idle so it becomes its own turn.
    try {
      held = await enqueueHoldFn({
        targetPid: session.pid,
        targetSessionId: session.sessionId,
        targetProcess: processId(session),
        ...(internal?.msgId && { webSend: true as const, terminalText: internal.terminalText }),
        targetName: labelFn(session),
        body,
        id: msgId,
        sender: senderIdentity,
      });
      // No drainer for a held target: it would read the gate and exit. The
      // interrupt that raised the gate discards the queue and releases it.
      if (!targetHeld) startHoldDrainerFn(session.pid);
    } catch (err) {
      // Fail closed: nothing was delivered and nothing is queued.
      return { success: false, message: `could not queue the message for ${labelFn(session)}: ${(err as Error).message}` };
    }
  } else {
    try {
      await deliverFn(session, body, msgId, {
        sender: senderIdentity,
        ...(priority !== undefined && { priority }),
      });
    } catch (err) {
      return { success: false, message: (err as Error).message };
    }
  }

  if (held && targetHeld) {
    notes.push(
      `the session is being interrupted, so nothing is delivered to it right now: queued as queue id ${held.id} (position ${held.seq}). An interrupt discards what it was holding, so this may be dropped - check use-code-cli send-hold before sending it again, or it may arrive twice.`,
    );
  } else if (held) {
    notes.push(
      `the session was ${session.status} when this was sent, so it was not handed to the running turn: queued for delivery when idle as queue id ${held.id} (position ${held.seq}). A background drainer delivers it as its own turn once the session is idle.`,
    );
  }
  if (replyHint === "skipped-no-sender") {
    notes.push("could not determine the sender session — reply instruction skipped.");
  }
  if (replyHint === "auto-reply") {
    notes.push("message looks like an automatic reply — no reply instruction appended.");
  }

  // --one-way is fire-and-forget: never record it in the reply ledger, so
  // the ledger only tracks messages that actually expect an answer.
  if (inReplyTo && !oneWay) {
    try {
      await recordReplyFn({
        inReplyTo,
        targetSessionId: session.sessionId,
        senderSessionId: sender?.sessionId,
        senderName: senderName ?? undefined,
        msgId,
        at: Date.now(),
      });
    } catch (err) {
      notes.push(
        `LEDGER NOT UPDATED (${(err as Error).message}): a duplicate answer to msg_id=${inReplyTo} will not be blocked.`,
      );
    }
  }

  const note = notes.map((n) => `\nNote: ${n}`).join("");

  return {
    success: true,
    message: held
      ? `Queued for ${labelFn(session)} (pid ${session.pid}): it will be delivered when the session is idle. queue id ${held.id}${note}`
      : `Sent to ${labelFn(session)} (pid ${session.pid}) msg_id=${msgId}${note}`,
    data: {
      pid: session.pid,
      sessionId: session.sessionId,
      msgId,
      sender: senderName ?? null,
      inReplyTo: inReplyTo ?? null,
      replyHint,
      ...(held && { held: true, queueId: held.id, queuePosition: held.seq }),
    },
  };
}
