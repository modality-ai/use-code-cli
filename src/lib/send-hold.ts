import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withLock } from "./file-lock";
import { useCodeCliDir } from "./state-paths";

/**
 * Sender-side hold queue for messages sent to a BUSY session.
 *
 * A busy target folds a `priority: "next"` message into its running turn (the
 * CLI logs the queued copy's removal as `absorbed_mid_turn`): the message is
 * read as a meta attachment inside someone else's turn, may be ignored, and
 * never gets an answer of its own. Holding it here instead - one durable file
 * per message, drained once the target is idle - gives every message its own
 * turn, in order, exactly once.
 *
 * Layout under ~/.use-code-cli/hold/:
 *   <targetPid>/<seq>-<msgId>.json   queued messages, name order is send order
 *   <targetPid>/claimed/...         drained copies (crash recovery only)
 *   <targetPid>/lock               serialises enqueue and drain for one target
 */

export type HoldStatus = "queued" | "delivering" | "failed";

export interface HoldItem {
  /** Queue id: the message's own msg_id, so a caller can correlate it. */
  id: string;
  seq: number;
  targetPid: number;
  targetSessionId?: string;
  targetName?: string;
  /** Envelope body, already carrying the reply instruction. */
  body: string;
  sender?: { socketPath?: string; sessionId?: string; name?: string };
  enqueuedAt: number;
  attempts: number;
  lastError?: string;
  status: HoldStatus;
}

function rootDir(): string {
  return join(useCodeCliDir(), "hold");
}

function targetDir(pid: number): string {
  return join(rootDir(), String(pid));
}

function lockFile(pid: number): string {
  return join(targetDir(pid), "lock");
}

function itemName(seq: number, id: string): string {
  return `${String(seq).padStart(10, "0")}-${id}.json`;
}

function isHoldItem(value: unknown): value is HoldItem {
  const v = value as HoldItem | null;
  return !!v && typeof v === "object" && typeof v.id === "string" && typeof v.body === "string" && typeof v.seq === "number";
}

async function writeItem(dir: string, item: HoldItem): Promise<void> {
  const path = join(dir, itemName(item.seq, item.id));
  const tmp = `${path}.tmp.${process.pid}`;
  await writeFile(tmp, JSON.stringify(item, null, 2));
  await rename(tmp, path);
}

async function readItem(path: string): Promise<HoldItem | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    return isHoldItem(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

/** Queued items for one target, oldest first. */
export async function listPending(targetPid: number): Promise<HoldItem[]> {
  const items: HoldItem[] = [];
  for (const file of await listFiles(targetDir(targetPid))) {
    const item = await readItem(join(targetDir(targetPid), file));
    if (item) items.push(item);
  }
  return items.sort((a, b) => a.seq - b.seq);
}

/** Every target with at least one queued item. */
export async function listPendingByTarget(): Promise<{ targetPid: number; items: HoldItem[] }[]> {
  let names: string[];
  try {
    names = await readdir(rootDir());
  } catch {
    return [];
  }
  const out: { targetPid: number; items: HoldItem[] }[] = [];
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const items = await listPending(pid);
    if (items.length) out.push({ targetPid: pid, items });
    else await removeIfEmpty(pid);
  }
  return out.sort((a, b) => a.targetPid - b.targetPid);
}

/**
 * Drop a target's hold directory once nothing is queued or claimed. It only
 * removes empty directories, so a message enqueued concurrently is never lost.
 */
async function removeIfEmpty(pid: number): Promise<void> {
  const dir = targetDir(pid);
  // A failed item still sits in claimed/ and stays reportable until it is cleared.
  if ((await listFailed(pid)).length > 0) return;
  try { await rmdir(join(dir, "claimed")); } catch {}
  try { await rmdir(dir); } catch {}
}

export interface EnqueueHoldInput {
  targetPid: number;
  targetSessionId?: string;
  targetName?: string;
  body: string;
  id?: string;
  sender?: HoldItem["sender"];
  now?: number;
}

/** Items whose delivery exhausted its attempts: kept, but never delivered again. */
export async function listFailed(targetPid: number): Promise<HoldItem[]> {
  const dir = join(targetDir(targetPid), "claimed");
  const items: HoldItem[] = [];
  for (const file of await listFiles(dir)) {
    const item = await readItem(join(dir, file));
    if (item?.status === "failed") items.push(item);
  }
  return items.sort((a, b) => a.seq - b.seq);
}

/**
 * Append one message to a target's queue. Serialised per target so two senders
 * can never mint the same sequence number (which would lose one on delivery).
 */
export async function enqueueHold(input: EnqueueHoldInput): Promise<HoldItem> {
  const dir = targetDir(input.targetPid);
  await mkdir(dir, { recursive: true });
  return withLock(lockFile(input.targetPid), async () => {
    const existing = await listPending(input.targetPid);
    const seq = (existing.at(-1)?.seq ?? 0) + 1;
    const item: HoldItem = {
      id: input.id ?? randomUUID(),
      seq,
      targetPid: input.targetPid,
      targetSessionId: input.targetSessionId,
      targetName: input.targetName,
      body: input.body,
      sender: input.sender,
      enqueuedAt: input.now ?? Date.now(),
      attempts: 0,
      status: "queued",
    };
    await writeItem(dir, item);
    return item;
  });
}

export type ClaimResult =
  | { claimed: true; item: HoldItem; finish: (outcome: FinishOutcome) => Promise<void> }
  | { claimed: false; reason: string };

export type FinishOutcome = { delivered: true } | { delivered: false; error: string };

/**
 * Atomically claim the oldest queued item for a target: under the target's
 * lock it is re-read by name, marked `delivering`, and moved into claimed/.
 * A second drainer finds nothing left to claim, so no message is sent twice.
 */
export async function claimNext(targetPid: number, maxAttempts = 5): Promise<ClaimResult> {
  const dir = targetDir(targetPid);
  await mkdir(dir, { recursive: true });
  return withLock(lockFile(targetPid), async (): Promise<ClaimResult> => {
    const files = await listFiles(dir);
    if (files.length === 0) return { claimed: false, reason: "empty" };
    const file = files[0]!;
    const source = join(dir, file);
    const item = await readItem(source);
    if (!item) {
      // Unreadable: drop it rather than retrying it forever (it can never parse).
      try { await unlink(source); } catch {}
      return { claimed: false, reason: "corrupt item removed" };
    }
    const claimedDir = join(dir, "claimed");
    await mkdir(claimedDir, { recursive: true });
    const claimedPath = join(claimedDir, file);
    const claimed: HoldItem = { ...item, status: "delivering", attempts: item.attempts + 1 };
    await writeItem(claimedDir, claimed);
    await unlink(source);

    const finish = async (outcome: FinishOutcome): Promise<void> => {
      if (outcome.delivered) {
        try { await unlink(claimedPath); } catch {}
        return;
      }
      // Failed: put it back at the head of the queue (same seq keeps order) so a
      // later drain retries it, unless it has exhausted its attempts.
      const failed: HoldItem = { ...claimed, status: "failed", lastError: outcome.error };
      if (claimed.attempts >= maxAttempts) {
        await writeItem(claimedDir, failed);
        return;
      }
      await writeItem(dir, { ...failed, status: "queued" });
      try { await unlink(claimedPath); } catch {}
    };
    return { claimed: true, item: claimed, finish };
  });
}
