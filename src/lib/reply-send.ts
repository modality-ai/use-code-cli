import { randomUUID } from "node:crypto";
import {
  currentSession,
  deliver,
  liveSessions,
  type LiveSession,
  type SenderIdentity,
} from "./peer";
import { appendReplyInstruction, hasReplyInstruction, isAutoReply } from "./reply";
import { cleanRepliesForSender, findReply, recordReply } from "./reply-ledger";
import { sessionLabel as label } from "./sessions";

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
  /** Injectable dependencies for testing. */
  deps?: SendWithReplyDeps;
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
    deps?: { kill?: (pid: number, signal: NodeJS.Signals) => void; sender?: SenderIdentity | null },
  ) => Promise<string>;
  label?: (session: LiveSession) => string;
}

/**
 * Deliver the message with the shared reply protocol: append the reply
 * instruction unless --one-way, the sender is unknown, or the text already
 * carries one; then record --in-reply-to in the ledger so the same session
 * cannot answer twice. One inbound message, one answer.
 *
 * The send path never interrupts the target. A busy session's turn is left
 * alone: the CLI queues a `priority: "next"` message and folds it into the
 * running turn (its queue bookkeeping logs the removal of the queued copy as
 * `absorbed_mid_turn`), so interrupting would only discard queued work. In
 * Claude Code 2.1.332 the messaging socket also does not serve
 * control_request frames, so an interrupt over it is a no-op anyway. For a
 * busy or waiting session the result says the message is queued and its
 * delivery unconfirmed instead of claiming the agent read it.
 */
export async function sendWithReply({
  session,
  message,
  sessions,
  oneWay,
  inReplyTo,
  force,
  deps,
}: SendWithReplyArgs) {
  const findReplyFn = deps?.findReply ?? findReply;
  const recordReplyFn = deps?.recordReply ?? recordReply;
  const cleanRepliesForSenderFn = deps?.cleanRepliesForSender ?? cleanRepliesForSender;
  const currentSessionFn = deps?.currentSession ?? currentSession;
  const liveSessionsFn = deps?.liveSessions ?? liveSessions;
  const deliverFn = deps?.deliver ?? deliver;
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

  const msgId = randomUUID();
  const body =
    replyHint === "appended"
      ? appendReplyInstruction(message, senderName!, { msgId, inReplyTo })
      : message;

  // Never interrupt here: see the doc comment. A mid-turn message is queued
  // and consumed by the running turn; cutting it short would drop the queue.

  // Attribute the message to the sending session so receivers display the
  // right name and route replies back to it. Without a socket deliver cannot
  // address the envelope, so leave it undefined and let env fallback apply.
  const senderIdentity: SenderIdentity | undefined = sender?.messagingSocketPath
    ? { socketPath: sender.messagingSocketPath, sessionId: sender.sessionId, name: senderName }
    : undefined;

  try {
    await deliverFn(session, body, msgId, { sender: senderIdentity });
  } catch (err) {
    return { success: false, message: (err as Error).message };
  }

  const notes: string[] = [];
  if (session.status === "busy" || session.status === "waiting") {
    notes.push(
      `the session was ${session.status} when this was sent: it is queued (priority "next") and read when the current turn finishes — delivery unconfirmed.`,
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
    message: `Sent to ${labelFn(session)} (pid ${session.pid}) msg_id=${msgId}${note}`,
    data: {
      pid: session.pid,
      sessionId: session.sessionId,
      msgId,
      sender: senderName ?? null,
      inReplyTo: inReplyTo ?? null,
      replyHint,
    },
  };
}
