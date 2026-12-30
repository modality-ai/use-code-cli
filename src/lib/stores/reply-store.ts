/**
 * Which msg_ids this machine already answered, so `--in-reply-to` is
 * idempotent even when an agent retries or two relays race:
 * ~/.use-code-cli/talk-replies.json.
 */
import { createJsonStore } from "./helper/json-store";
import { isReplyRecord, keyOf, pruneSelfReplies, type ReplyRecord } from "./helper/reply-record";
import type { Store } from "./helper/store-type";

/** Bound the file so a broken caller cannot grow it without limit. */
const MAX_ENTRIES = 200;

/** Missing or corrupt: an empty ledger is always safe, so a corrupt file is reset. */
export const replyStore: Store<ReplyRecord[]> = createJsonStore({
  name: "talk-replies.json",
  lock: "talk-state.lock",
  parse: (value) => (Array.isArray(value) ? value.filter(isReplyRecord) : undefined),
  empty: () => [],
  expected: "a JSON array of reply records",
  onCorrupt: "reset",
});

/** The reply this session already sent to `inReplyTo`, if any. */
export async function findReply(inReplyTo: string, targetSessionId: string): Promise<ReplyRecord | undefined> {
  const key = keyOf(inReplyTo, targetSessionId);
  return replyStore.read().find((r) => keyOf(r.inReplyTo, r.targetSessionId) === key);
}

/** All reply records whose target session is `targetSessionId`. */
export async function findRepliesForTarget(targetSessionId: string): Promise<ReplyRecord[]> {
  return replyStore.read().filter((r) => r.targetSessionId === targetSessionId);
}

/** Remember a sent reply. */
export async function recordReply(record: ReplyRecord): Promise<void> {
  const key = keyOf(record.inReplyTo, record.targetSessionId);
  await replyStore.update((entries) => {
    const kept = entries.filter((r) => keyOf(r.inReplyTo, r.targetSessionId) !== key);
    kept.push(record);
    return kept.slice(-MAX_ENTRIES);
  });
}

/** Remove ledger entries whose target is the sender session (self-replies). */
export async function cleanRepliesForSender(senderSessionId: string): Promise<number> {
  return removeRecords((records) => pruneSelfReplies(records, senderSessionId));
}

/** Remove reply records matching `inReplyTo` + `targetSessionId`. Returns count removed. */
export async function removeReply(inReplyTo: string, targetSessionId: string): Promise<number> {
  return removeRecords((records) =>
    records.filter((r) => !(r.inReplyTo === inReplyTo && r.targetSessionId === targetSessionId)),
  );
}

/** Apply `prune`; returns how many records went. The file is rewritten only if any did. */
async function removeRecords(prune: (records: ReplyRecord[]) => ReplyRecord[]): Promise<number> {
  let removed = 0;
  await replyStore.update((before) => {
    const kept = prune(before);
    removed = before.length - kept.length;
    return removed > 0 ? kept.slice(-MAX_ENTRIES) : before;
  });
  return removed;
}
