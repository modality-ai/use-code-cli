import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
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
 *   <targetPid>/hold.json          the hold gate: no delivery while it exists
 *   <targetPid>/drainer.json       the current drainer's ownership claim
 *   discarded/<msgId>              empty marker: this message was thrown away
 */

export type HoldStatus = "queued" | "delivering" | "failed";

export interface HoldItem {
  /** Queue id: the message's own msg_id, so a caller can correlate it. */
  id: string;
  seq: number;
  targetPid: number;
  targetSessionId?: string;
  /** The process it is for (processId): the same one after /clear, never one
   *  that got the pid later. Absent on items queued before this was recorded. */
  targetProcess?: string;
  /** The person sent it from the chat page: `id` is the page's send id. */
  webSend?: true;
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

function gateFile(pid: number): string {
  return join(targetDir(pid), "hold.json");
}

/**
 * Bookkeeping files that share a target's directory with its queued items.
 * They must never be read as items: claimNext() takes the first .json by name
 * and deletes anything that does not parse as one.
 */
const RESERVED_FILES = new Set(["hold.json", "drainer.json"]);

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
    return (await readdir(dir))
      .filter((f) => f.endsWith(".json") && !RESERVED_FILES.has(f))
      .sort();
  } catch {
    return [];
  }
}

/** Long enough that no chat page still waits for the message. */
const DISCARD_MARK_MS = 7 * 24 * 60 * 60 * 1000;

function discardedDir(): string {
  return join(rootDir(), "discarded");
}

function discardMark(id: string): string {
  return join(discardedDir(), encodeURIComponent(id));
}

/** Leave the marker, and drop the old ones. Best effort: a discard goes on without it. */
async function markDiscarded(id: string): Promise<void> {
  try {
    await mkdir(discardedDir(), { recursive: true });
    await writeFile(discardMark(id), "");
    for (const file of await readdir(discardedDir())) {
      const path = join(discardedDir(), file);
      if (Date.now() - (await stat(path)).mtimeMs > DISCARD_MARK_MS) await unlink(path);
    }
  } catch (err) {
    console.error("[hold] could not record the discard of %s: %s", id, (err as Error)?.message ?? String(err));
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
    // A held target is reported even with an empty queue: the gate is state
    // the user has to be able to see (and clear) without a message to hang it on.
    // Only while its process is alive, though - pruneTargetDir clears the rest.
    if (items.length || ((await readTargetHold(pid)) && isTargetAlive(pid))) out.push({ targetPid: pid, items });
    else await pruneTargetDir(pid);
  }
  return out.sort((a, b) => a.targetPid - b.targetPid);
}

/**
 * The hold gate for one target's queue: while it exists the drainer delivers
 * nothing, so stopping a turn cannot be undone by the next queued message
 * starting a new one (delivery also SIGCONTs a frozen process, which would thaw
 * a session mid-stop).
 *
 * It is an internal detail of interruptTarget, which raises it for the seconds
 * its stop ladder takes and always releases it afterwards.
 */
export interface HoldGate {
  targetPid: number;
  at: number;
}

/** Hold a target's queue. Idempotent: holding twice just refreshes the marker. */
export async function holdTargetQueue(
  targetPid: number,
  input: { now?: number } = {},
): Promise<HoldGate> {
  const dir = targetDir(targetPid);
  const gate: HoldGate = {
    targetPid,
    at: input.now ?? Date.now(),
  };
  const path = gateFile(targetPid);
  const tmp = `${path}.tmp.${process.pid}`;
  const write = async (): Promise<void> => {
    await mkdir(dir, { recursive: true });
    await writeFile(tmp, JSON.stringify(gate, null, 2));
    await rename(tmp, path);
  };
  try {
    await write();
  } catch (err) {
    // pruneTargetDir can rmdir this target's directory between the mkdir and the
    // write. Losing the gate is not an option (the caller has already stopped,
    // or is about to stop, a turn), so re-create it and write again.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    await write();
  }
  return gate;
}

/** The target's hold gate, or undefined when its queue is flowing. */
export async function readTargetHold(targetPid: number): Promise<HoldGate | undefined> {
  try {
    const value = JSON.parse(await readFile(gateFile(targetPid), "utf8")) as Partial<HoldGate>;
    // An unparseable or truncated marker still means "held": a half-written
    // gate must fail closed, never let a held queue be driven.
    return { targetPid, at: typeof value?.at === "number" ? value.at : 0 };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    // Fail closed, but say why: an unreadable gate cannot be unlinked either
    // (it fails the same way), so a silent one is a wedged queue.
    console.error(
      "[hold] gate marker for pid %d is unreadable, treating the queue as held: %s",
      targetPid,
      (err as Error)?.message ?? String(err),
    );
    return { targetPid, at: 0 };
  }
}

/**
 * Whether the target process still exists. EPERM means it does: the signal was
 * refused, not undeliverable.
 */
function isTargetAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Release a target's queue. Returns true when it really was held. */
export async function releaseTargetQueue(targetPid: number): Promise<boolean> {
  try {
    await unlink(gateFile(targetPid));
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop a target's hold directory once nothing is queued or claimed. It only
 * removes empty directories, so a message enqueued concurrently is never lost.
 *
 * Call it outside the target's lock: it takes that lock itself to remove
 * claimed/ (so it cannot race claimNext writing into it), then removes the
 * directory after releasing it - the lock file lives there, so the rmdir can
 * only succeed outside the lock. A sender racing that last rmdir recovers in
 * withTargetLock. Best effort: a failed prune just leaves the directory.
 */
export async function pruneTargetDir(pid: number): Promise<void> {
  const dir = targetDir(pid);
  // A failed item still sits in claimed/ and stays reportable until it is cleared.
  if ((await listFailed(pid)).length > 0) return;
  // A held target keeps its directory: dropping it would silently release the
  // gate and let the next send drain into a session mid-stop. A gate left by a
  // process that has since exited is the opposite case - nothing will ever
  // interrupt a dead session, so nothing would clear it, and a pid reused by a
  // new session would find its queue blocked from the first message.
  if (await readTargetHold(pid)) {
    if (isTargetAlive(pid)) return;
    await releaseTargetQueue(pid);
  }
  // Nothing is queued, claimed or gated, so this directory is dead.
  try {
    await withTargetLock(pid, async () => {
      try { await rmdir(join(dir, "claimed")); } catch {}
    });
  } catch {
    return;
  }
  try { await rmdir(dir); } catch {}
}

/**
 * Prune the directories of targets whose process has exited. Live targets are
 * left alone even when empty: their own drain or interrupt prunes them.
 * Returns the pids whose directory is gone afterwards.
 */
export async function pruneDeadTargets(): Promise<number[]> {
  let names: string[];
  try {
    names = await readdir(rootDir());
  } catch {
    return [];
  }
  const pruned: number[] = [];
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0 || isTargetAlive(pid)) continue;
    await pruneTargetDir(pid);
    try {
      await readdir(targetDir(pid));
    } catch {
      pruned.push(pid);
    }
  }
  return pruned;
}

/**
 * Errors from creating the lock file in a directory that a pruneTargetDir
 * removed under it: ENOENT, or EINVAL on macOS when the rmdir lands mid-open.
 */
const DIR_VANISHED = new Set(["ENOENT", "EINVAL"]);
const LOCK_DIR_RETRIES = 5;

/**
 * Run `fn` under the target's lock. withLock creates the directory and then the
 * lock file; a pruneTargetDir in between makes that open fail. Only that case
 * is retried (withLock re-creates the directory), a bounded number of times
 * since another prune can land in the same window again: an error thrown by
 * `fn` itself is real and must not run `fn` twice.
 */
async function withTargetLock<T>(pid: number, fn: () => Promise<T>): Promise<T> {
  let entered = false;
  const run = (): Promise<T> => {
    entered = true;
    return fn();
  };
  for (let attempt = 1; ; attempt++) {
    try {
      return await withLock(lockFile(pid), run);
    } catch (err) {
      const vanished = DIR_VANISHED.has((err as NodeJS.ErrnoException)?.code ?? "");
      if (entered || !vanished || attempt >= LOCK_DIR_RETRIES) throw err;
    }
  }
}

/**
 * Drop every queued message for a target and return what was dropped.
 *
 * This is the interrupt's counterpart to the hold gate. `send-hold --stop`
 * ends the running turn and must leave the session genuinely idle, so a message
 * typed ahead while it was busy cannot become the next turn behind the user's
 * back - the one thing an interrupt promises is that what you send next is what
 * runs next.
 *
 * Taken under the target's lock, so a send racing the discard either lands
 * before it (and is dropped) or waits until after it (and survives as the next
 * turn), never half-written. Items a drainer has already claimed are not
 * touched: that delivery is in flight and cannot be recalled.
 */
export async function discardPending(targetPid: number): Promise<HoldItem[]> {
  const dir = targetDir(targetPid);
  // The sweep runs inside the lock so it cannot interleave with an enqueue.
  // It does not prune: pruning takes this same lock, and the gate is still up.
  // interruptTarget prunes the empty shell after releasing the gate.
  return withTargetLock(targetPid, async () => {
    const dropped: HoldItem[] = [];
    for (const item of await listPending(targetPid)) {
      // The marker first: a reader must never find the message in neither
      // place, which is what a delivered one looks like.
      await markDiscarded(item.id);
      try {
        await unlink(join(dir, itemName(item.seq, item.id)));
        dropped.push(item);
      } catch {
        // Not dropped by us, so it is not reported as dropped.
        await unlink(discardMark(item.id)).catch(() => {});
      }
    }
    return dropped;
  });
}

/**
 * Where a message stands that was held: "queued" (or being delivered),
 * "failed" (no longer going to be delivered by itself) or "discarded". One that
 * is in none of these places was delivered, or never held.
 */
type SendState = "queued" | "failed" | "discarded";

/** A claimed item whose drainer died will never be finished. */
async function drainerAlive(targetPid: number): Promise<boolean> {
  try {
    const { pid } = JSON.parse(await readFile(join(targetDir(targetPid), "drainer.json"), "utf8")) as { pid?: number };
    return typeof pid === "number" && isTargetAlive(pid);
  } catch {
    return false;
  }
}

async function eachHeld(visit: (id: string, state: SendState, path: string, targetPid: number) => void): Promise<void> {
  let names: string[];
  try {
    names = await readdir(rootDir());
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const dir = targetDir(pid);
    // Items move from the queue to claimed/, so read in that order.
    for (const file of await listFiles(dir)) {
      const item = await readItem(join(dir, file));
      // Queues belong to a process: one that has exited never drains.
      if (item) visit(item.id, isTargetAlive(pid) ? "queued" : "failed", join(dir, file), pid);
    }
    for (const file of await listFiles(join(dir, "claimed"))) {
      const path = join(dir, "claimed", file);
      const item = await readItem(path);
      if (!item) continue;
      let state: SendState = item.status === "failed" ? "failed" : "queued";
      if (state === "queued" && !(await drainerAlive(pid))) {
        // The drainer removes the item, then its own claim: look again, or a
        // delivery that just finished would read as failed.
        if (!(await access(path).then(() => true, () => false))) continue;
        state = "failed";
      }
      visit(item.id, state, path, pid);
    }
  }
}

/** Every held message this machine knows of, by id. The disk is the truth: a
 *  discard or a failure may come from another process, or before a restart. */
export async function sendStates(): Promise<Record<string, SendState>> {
  const states: Record<string, SendState> = {};
  await eachHeld((id, state) => {
    if (states[id] !== "queued") states[id] = state;
  });
  for (const file of await readdir(discardedDir()).catch(() => [] as string[])) {
    states[decodeURIComponent(file)] ??= "discarded";
  }
  return states;
}

/** Forget that a message failed or was discarded, so it can be sent again. A
 *  message still on its way is left alone. */
export async function forgetSend(id: string): Promise<void> {
  const failed: { path: string; pid: number }[] = [];
  await eachHeld((held, state, path, pid) => {
    if (held === id && state === "failed") failed.push({ path, pid });
  });
  for (const { path, pid } of failed) {
    await unlink(path).catch(() => {});
    await pruneTargetDir(pid);
  }
  await unlink(discardMark(id)).catch(() => {});
}

export interface EnqueueHoldInput {
  targetPid: number;
  targetSessionId?: string;
  targetProcess?: string;
  webSend?: true;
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
  return withTargetLock(input.targetPid, async () => {
    const existing = await listPending(input.targetPid);
    const seq = (existing.at(-1)?.seq ?? 0) + 1;
    const item: HoldItem = {
      id: input.id ?? randomUUID(),
      seq,
      targetPid: input.targetPid,
      targetSessionId: input.targetSessionId,
      targetProcess: input.targetProcess,
      webSend: input.webSend,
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

export type FinishOutcome = { delivered: true } | { delivered: false; error: string; /** Trying again cannot help. */ final?: true };

/**
 * Atomically claim the oldest queued item for a target: under the target's
 * lock it is re-read by name, marked `delivering`, and moved into claimed/.
 * A second drainer finds nothing left to claim, so no message is sent twice.
 */
export async function claimNext(targetPid: number, maxAttempts = 5): Promise<ClaimResult> {
  const dir = targetDir(targetPid);
  return withTargetLock(targetPid, async (): Promise<ClaimResult> => {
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
    const claimedPath = join(claimedDir, file);
    const claimed: HoldItem = { ...item, status: "delivering", attempts: item.attempts + 1 };
    // pruneTargetDir removes claimed/ only under this lock, so it stays put here.
    await mkdir(claimedDir, { recursive: true });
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
      if (outcome.final || claimed.attempts >= maxAttempts) {
        await writeItem(claimedDir, failed);
        return;
      }
      await writeItem(dir, { ...failed, status: "queued" });
      try { await unlink(claimedPath); } catch {}
    };
    return { claimed: true, item: claimed, finish };
  });
}
