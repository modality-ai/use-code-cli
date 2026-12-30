import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withLock } from "./file-lock";
import { useCodeCliDir } from "./state-paths";

/**
 * REASON: A busy session folds a new message into its running turn and may never answer it. One
 * file per message under ~/.use-code-cli/hold/<targetPid>/ holds it until the session is idle, so
 * that each message gets its own turn, in order.
 */

export type HoldStatus = "queued" | "delivering" | "failed";

export interface HoldItem {
  /** INFO: The msg_id of the message, or the send id of the page for a web send. */
  id: string;
  seq: number;
  targetPid: number;
  targetSessionId?: string;
  /**
   * REASON: The process id from processId() stays the same after a /clear and never matches a later
   * process with the same pid. Items from older versions do not have it.
   */
  targetProcess?: string;
  /** INFO: Set when the person sent the message from the chat page. */
  webSend?: true;
  /**
   * INFO: Set only for a web send: the text to type into the terminal of the session. Without it,
   * `body` goes over the socket.
   */
  terminalText?: string;
  /** INFO: Set when the text is in the input box of the terminal but Enter was not accepted. */
  unsubmitted?: true;
  targetName?: string;
  /** INFO: The body of the envelope, which already holds the reply instruction. */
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
 * REASON: These files share the folder with the queued items. claimNext() deletes a .json file that
 * is not an item, so they must never be read as items.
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

/** INFO: Seven days in milliseconds. No chat page still waits for a message after that time. */
const DISCARD_MARK_MS = 7 * 24 * 60 * 60 * 1000;

function discardedDir(): string {
  return join(rootDir(), "discarded");
}

function discardMark(id: string): string {
  return join(discardedDir(), encodeURIComponent(id));
}

/** REASON: An error is only logged, because the discard must go on without its marker. */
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

/** INFO: The oldest item comes first. */
export async function listPending(targetPid: number): Promise<HoldItem[]> {
  const items: HoldItem[] = [];
  for (const file of await listFiles(targetDir(targetPid))) {
    const item = await readItem(join(targetDir(targetPid), file));
    if (item) items.push(item);
  }
  return items.sort((a, b) => a.seq - b.seq);
}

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
    // REASON: A held target is listed even with an empty queue, because the user must be able to
    // see and clear the hold. pruneTargetDir removes the hold of a process that has ended.
    if (items.length || ((await readTargetHold(pid)) && isTargetAlive(pid))) out.push({ targetPid: pid, items });
    else await pruneTargetDir(pid);
  }
  return out.sort((a, b) => a.targetPid - b.targetPid);
}

/**
 * REASON: Nothing is delivered while this gate exists, because a delivery would start a new turn or
 * wake a frozen process while an interrupt is stopping the session. interruptTarget raises and
 * releases it.
 */
export interface HoldGate {
  targetPid: number;
  at: number;
}

/** INFO: A second call only renews the time of the gate. */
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
    // REASON: pruneTargetDir can remove the folder between the mkdir and the write. The caller
    // relies on the gate while it stops a turn, so it is written again.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    await write();
  }
  return gate;
}

/** INFO: The result is undefined when the queue is not held. */
export async function readTargetHold(targetPid: number): Promise<HoldGate | undefined> {
  try {
    const value = JSON.parse(await readFile(gateFile(targetPid), "utf8")) as Partial<HoldGate>;
    // REASON: A gate without a readable time still counts as held, so that a damaged file never
    // lets a message through.
    return { targetPid, at: typeof value?.at === "number" ? value.at : 0 };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    // REASON: An unreadable gate counts as held and is logged, because it may be impossible to
    // delete and would then block the queue without a trace.
    console.error(
      "[hold] gate marker for pid %d is unreadable, treating the queue as held: %s",
      targetPid,
      (err as Error)?.message ?? String(err),
    );
    return { targetPid, at: 0 };
  }
}

/** INFO: EPERM means that the process exists but may not be signalled. */
function isTargetAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** INFO: The result is true when the queue was really held. */
export async function releaseTargetQueue(targetPid: number): Promise<boolean> {
  try {
    await unlink(gateFile(targetPid));
    return true;
  } catch {
    return false;
  }
}

/**
 * REASON: This must run outside the target's lock: it takes that lock itself, and the lock file
 * lies in the folder that is removed. Only empty folders are removed, so a new message is never
 * lost.
 */
export async function pruneTargetDir(pid: number): Promise<void> {
  const dir = targetDir(pid);
  // REASON: A failed item stays in claimed/ so that it can be reported until it is cleared.
  if ((await listFailed(pid)).length > 0) return;
  // REASON: Removing the folder would release the hold of a live session in the middle of a stop.
  // The hold of a dead process is released, or a new session with the same pid would be blocked.
  if (await readTargetHold(pid)) {
    if (isTargetAlive(pid)) return;
    await releaseTargetQueue(pid);
  }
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
 * INFO: Only targets whose process has ended are pruned. The result holds the pids whose folder is
 * gone.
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
 * INFO: The codes for opening the lock file in a folder that was just removed. macOS gives EINVAL
 * when the removal happens during the open.
 */
const DIR_VANISHED = new Set(["ENOENT", "EINVAL"]);
const LOCK_DIR_RETRIES = 5;

/**
 * REASON: Only a folder that vanished before `fn` started is retried, because an error of `fn`
 * itself must not run it twice. The retries are limited because another prune can remove the folder
 * again.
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
 * REASON: A message queued before an interrupt must not become the next turn, so all are dropped.
 * The lock keeps a new send from being half dropped; a message that a drainer has claimed cannot be
 * recalled.
 */
export async function discardPending(targetPid: number): Promise<HoldItem[]> {
  const dir = targetDir(targetPid);
  // REASON: The folder is not pruned here, because pruning takes this same lock and the hold is
  // still up. interruptTarget prunes it after the release.
  return withTargetLock(targetPid, async () => {
    const dropped: HoldItem[] = [];
    for (const item of await listPending(targetPid)) {
      // REASON: The marker is written first, because a message found neither in the queue nor as a
      // marker looks like a delivered one.
      await markDiscarded(item.id);
      try {
        await unlink(join(dir, itemName(item.seq, item.id)));
        dropped.push(item);
      } catch {
        // REASON: The file was already gone, so this call did not drop the message and must not
        // report it.
        await unlink(discardMark(item.id)).catch(() => {});
      }
    }
    return dropped;
  });
}

/**
 * INFO: "queued" includes a delivery that runs now, and "unsubmitted" text waits for Enter in the
 * terminal. A message with no state was delivered or never held.
 */
type SendState = "queued" | "failed" | "unsubmitted" | "discarded";

/**
 * REASON: A claimed item whose drainer has died will never be finished, so the drainer is checked.
 */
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
    // REASON: Items move from the queue to claimed/, so reading in this order cannot miss one.
    for (const file of await listFiles(dir)) {
      const item = await readItem(join(dir, file));
      // REASON: A queue belongs to one process, and it is never drained after that process has
      // ended.
      if (item) visit(item.id, isTargetAlive(pid) ? "queued" : "failed", join(dir, file), pid);
    }
    for (const file of await listFiles(join(dir, "claimed"))) {
      const path = join(dir, "claimed", file);
      const item = await readItem(path);
      if (!item) continue;
      let state: SendState = item.unsubmitted ? "unsubmitted" : item.status === "failed" ? "failed" : "queued";
      if (state === "queued" && !(await drainerAlive(pid))) {
        // REASON: The drainer removes the item before its own claim, so the file is checked again.
        // Otherwise a delivery that just finished would read as failed.
        if (!(await access(path).then(() => true, () => false))) continue;
        state = "failed";
      }
      visit(item.id, state, path, pid);
    }
  }
}

/**
 * REASON: The states are read from the disk because another process, or this one before a restart,
 * may have discarded or failed a message. The keys are message ids.
 */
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

/**
 * REASON: A failed or discarded message is forgotten so that it can be sent again. One that is
 * still on its way is left alone, or it would arrive twice.
 */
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
  terminalText?: string;
  targetName?: string;
  body: string;
  id?: string;
  sender?: HoldItem["sender"];
  now?: number;
}

/** INFO: Failed items are kept, but they are never delivered again. */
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
 * REASON: The lock keeps two senders from using the same sequence number, which would lose one of
 * the messages.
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
      terminalText: input.webSend && input.terminalText,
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

export type FinishOutcome = { delivered: true } | { delivered: false; error: string; /** INFO: Set when another attempt cannot help. */ final?: true; unsubmitted?: true };

/**
 * REASON: The oldest item is moved to claimed/ under the lock, so a second drainer cannot send it
 * again.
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
      // REASON: An unreadable item can never be delivered and would block the queue, so it is
      // removed.
      try { await unlink(source); } catch {}
      return { claimed: false, reason: "corrupt item removed" };
    }
    const claimedDir = join(dir, "claimed");
    const claimedPath = join(claimedDir, file);
    const claimed: HoldItem = { ...item, status: "delivering", attempts: item.attempts + 1 };
    // REASON: pruneTargetDir removes claimed/ only under this lock, so the folder cannot vanish
    // here.
    await mkdir(claimedDir, { recursive: true });
    await writeItem(claimedDir, claimed);
    await unlink(source);

    const finish = async (outcome: FinishOutcome): Promise<void> => {
      if (outcome.delivered) {
        try { await unlink(claimedPath); } catch {}
        return;
      }
      // REASON: A failed item goes back with the same `seq`, so it keeps its place at the head of
      // the queue. It stays in claimed/ when no attempt is left.
      const failed: HoldItem = { ...claimed, status: "failed", lastError: outcome.error, ...(outcome.unsubmitted && { unsubmitted: true as const }) };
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
