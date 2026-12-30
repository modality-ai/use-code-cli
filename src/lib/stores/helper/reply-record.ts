/** One answered message in the reply ledger (../reply-store.ts), and pure helpers over a list of them. */

export interface ReplyRecord {
  /** msg_id of the message being answered. */
  inReplyTo: string;
  /** sessionId of the session the answer was delivered to. */
  targetSessionId: string;
  /** sessionId of the session that originally sent the message. */
  senderSessionId?: string;
  /** Name of the original sender. */
  senderName?: string;
  /** msg_id assigned to the answer. */
  msgId: string;
  /** Milliseconds since the epoch. */
  at: number;
}

/** Identity of a record: one answer per (target session, original msg_id). */
export function keyOf(inReplyTo: string, targetSessionId: string): string {
  return `${targetSessionId}\u0000${inReplyTo}`;
}

export function isReplyRecord(value: unknown): value is ReplyRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.inReplyTo === "string" &&
    typeof r.targetSessionId === "string" &&
    typeof r.msgId === "string" &&
    typeof r.at === "number"
  );
}

/** Pure core: drop ledger entries whose target is the sender session (self-replies). */
export function pruneSelfReplies(
  records: ReplyRecord[],
  senderSessionId: string,
): ReplyRecord[] {
  return records.filter((r) => r.targetSessionId !== senderSessionId);
}
