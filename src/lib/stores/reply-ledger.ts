import { jsonFile } from "./json-file";

/**
 * Small per-user state file for loop safety: which msg_ids this machine
 * already answered, so `--in-reply-to` is idempotent even when an agent
 * retries or two relays race.
 *
 * The file is read-modify-written, so every write takes the lock.
 */

/** Bound the file so a broken caller cannot grow it without limit. */
const MAX_ENTRIES = 200;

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

function keyOf(inReplyTo: string, targetSessionId: string): string {
  return `${targetSessionId}\u0000${inReplyTo}`;
}

function isReplyRecord(value: unknown): value is ReplyRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.inReplyTo === "string" &&
    typeof r.targetSessionId === "string" &&
    typeof r.msgId === "string" &&
    typeof r.at === "number"
  );
}

/** Missing or corrupt: an empty ledger is always safe, so a corrupt file is reset. */
const store = jsonFile<ReplyRecord[]>({
  name: "talk-replies.json",
  lock: "talk-state.lock",
  parse: (value) => (Array.isArray(value) ? value.filter(isReplyRecord) : undefined),
  empty: () => [],
  expected: "a JSON array of reply records",
  onCorrupt: "reset",
});

function loadReplies(): ReplyRecord[] {
  return store.read();
}

/** The reply this session already sent to `inReplyTo`, if any. */
export async function findReply(
  inReplyTo: string,
  targetSessionId: string,
): Promise<ReplyRecord | undefined> {
  const key = keyOf(inReplyTo, targetSessionId);
  return loadReplies().find(
    (r) => keyOf(r.inReplyTo, r.targetSessionId) === key,
  );
}

/** Remember a sent reply. Atomic write: a crash never corrupts the ledger. */
export async function recordReply(record: ReplyRecord): Promise<void> {
  const key = keyOf(record.inReplyTo, record.targetSessionId);
  await store.update((entries) => {
    const kept = entries.filter((r) => keyOf(r.inReplyTo, r.targetSessionId) !== key);
    kept.push(record);
    return kept.slice(-MAX_ENTRIES);
  });
}

/** Pure core: drop ledger entries whose target is the sender session (self-replies). */
export function pruneSelfReplies(
  records: ReplyRecord[],
  senderSessionId: string,
): ReplyRecord[] {
  return records.filter((r) => r.targetSessionId !== senderSessionId);
}

/** Apply `prune`; returns how many records went. The file is rewritten only if any did. */
async function removeRecords(prune: (records: ReplyRecord[]) => ReplyRecord[]): Promise<number> {
  let removed = 0;
  await store.update((before) => {
    const kept = prune(before);
    removed = before.length - kept.length;
    return removed > 0 ? kept.slice(-MAX_ENTRIES) : before;
  });
  return removed;
}

/** Remove ledger entries whose target is the sender session (self-replies). */
export async function cleanRepliesForSender(senderSessionId: string): Promise<number> {
  return removeRecords((records) => pruneSelfReplies(records, senderSessionId));
}

/** All reply records whose target session is `targetSessionId`. */
export async function findRepliesForTarget(targetSessionId: string): Promise<ReplyRecord[]> {
  return loadReplies().filter((r) => r.targetSessionId === targetSessionId);
}

/** Remove reply records matching `inReplyTo` + `targetSessionId`. Returns count removed. */
export async function removeReply(inReplyTo: string, targetSessionId: string): Promise<number> {
  return removeRecords((records) =>
    records.filter((r) => !(r.inReplyTo === inReplyTo && r.targetSessionId === targetSessionId)),
  );
}
