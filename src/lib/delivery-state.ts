import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { useCodeCliDir } from "./state-paths";

/**
 * When this machine last delivered a queued ("next") message to a session.
 *
 * The receiver queues `priority: "next"` messages to be consumed after the
 * current turn. Interrupting that turn throws the queued message away with it
 * (the CLI logs the removal as `absorbed_mid_turn`), so a second send that
 * interrupts again loses the first message. One marker per target session pid
 * lets the sender skip the interrupt while its own delivery is still pending.
 *
 * A marker counts only for the same process: a different `procStart` or
 * session id means another session reused the pid, so the marker reads as
 * absent.
 */

/** How long a delivery may still be queued before we stop assuming it is. */
export const DELIVERY_PENDING_MS = 120_000;

function markerDir(): string {
  return join(useCodeCliDir(), "delivery");
}

function markerFile(pid: number): string {
  return join(markerDir(), `${pid}.json`);
}

export interface DeliveryMarker {
  pid: number;
  sessionId: string;
  procStart?: string;
  at: number;
}

/** Record that a "next" message was just delivered to `pid`. */
export async function recordDelivery(marker: DeliveryMarker): Promise<void> {
  try {
    await mkdir(markerDir(), { recursive: true });
    const path = markerFile(marker.pid);
    // Unique per write: concurrent sends from one process must not share a tmp file.
    const tmp = `${path}.tmp.${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(marker));
    await rename(tmp, path);
  } catch {
    // Best-effort: losing the marker only restores the old interrupt-every-send
    // behaviour, it must never fail a send.
  }
  await pruneExpiredMarkers(marker.at);
}

/**
 * Delete markers (and orphaned tmp files) older than DELIVERY_PENDING_MS.
 * Why not LRU: an expired marker can never report pending, so age alone
 * decides what is dead; no size cap or access order is needed.
 */
async function pruneExpiredMarkers(now: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(markerDir());
  } catch {
    return;
  }
  await Promise.all(
    names.map(async (name) => {
      const file = join(markerDir(), name);
      try {
        if (now - (await stat(file)).mtimeMs >= DELIVERY_PENDING_MS) await unlink(file);
      } catch {
        // Already removed by a concurrent sender.
      }
    }),
  );
}

/** True when this machine delivered a "next" message to `session` recently. */
export async function deliveryPending(
  session: { pid: number; sessionId: string; procStart?: string },
  now: number = Date.now(),
): Promise<boolean> {
  try {
    const marker = JSON.parse(await readFile(markerFile(session.pid), "utf8")) as DeliveryMarker;
    return (
      marker.pid === session.pid &&
      marker.sessionId === session.sessionId &&
      marker.procStart === session.procStart &&
      now - marker.at >= 0 &&
      now - marker.at < DELIVERY_PENDING_MS
    );
  } catch {
    return false;
  }
}
