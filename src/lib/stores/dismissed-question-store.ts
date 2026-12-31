/**
 * INFO: ~/.use-code-cli/dismissed-questions.json holds the replies the user marked "No reply needed", as an
 * array of transcript entry uuids, newest last.
 */
import { createJsonStore } from "./helper/json-store";
import type { Store } from "./helper/store-type";

/** REASON: Only a session's newest reply can still ask something, so the oldest ids are dropped past this count. */
const MAX_IDS = 500;

const dismissedQuestionStore: Store<string[]> = createJsonStore({
  name: "dismissed-questions.json",
  lock: "dismissed-questions.lock",
  parse: (value) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined),
  empty: () => [],
  expected: "a JSON array of reply ids",
  onCorrupt: "reset",
});

export function isDismissed(replyId: string): boolean {
  return dismissedQuestionStore.read().includes(replyId);
}

export async function dismissReply(replyId: string): Promise<void> {
  await dismissedQuestionStore.update((ids) => [...ids.filter((id) => id !== replyId), replyId].slice(-MAX_IDS));
}
