import { selfCommand } from "./self-command";

/**
 * Start the drainer for a target's hold queue in the background.
 *
 * Best-effort by design: the message is already durable on disk, so a failed
 * spawn only delays delivery until the next send or an explicit `send-hold
 * drain` retries. Returns the spawned pid, or undefined when it could not start.
 */
export function startHoldDrainer(targetPid: number): number | undefined {
  try {
    const proc = Bun.spawn(selfCommand("send-hold-host", [String(targetPid)]), {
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
