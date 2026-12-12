import { existsSync } from "node:fs";
import { join } from "node:path";

/** Detached drainer entry point, resolved next to this module (ts in the repo, js when built). */
function sendHoldHostEntry(): string {
  const base = join(import.meta.dir, "../scripts/send-hold-host");
  return existsSync(`${base}.ts`) ? `${base}.ts` : `${base}.js`;
}

/**
 * Start the drainer for a target's hold queue in the background.
 *
 * Best-effort by design: the message is already durable on disk, so a failed
 * spawn only delays delivery until the next send or an explicit `send-hold
 * drain` retries. Returns the spawned pid, or undefined when it could not start.
 */
export function startHoldDrainer(targetPid: number): number | undefined {
  try {
    const proc = Bun.spawn([process.execPath, sendHoldHostEntry(), String(targetPid)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    try { proc.unref(); } catch { /* already detached */ }
    return proc.pid;
  } catch {
    return undefined;
  }
}
