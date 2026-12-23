import { z } from "zod";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import type { CLICommand } from "modality-cli-kit";
import { captureDesktop, defaultRunner, desktopCaptureSupported, SCREEN_RECORDING_HINT, type ProcessRunner, type StepResult } from "../../lib/desktop-capture";
import { displayAwake, WAKE_HINT } from "../../lib/wake";

const WakeArgsSchema = z.object({});

/** Collision-free check-capture name; nothing user-supplied goes into it but the extension. */
function uniqueName(ext: string): string {
  return `wake-${Date.now()}-${randomBytes(6).toString("hex")}${ext}`;
}

/**
 * The real check: one tiny capture of a 1x1 corner. Its cost is one screencapture,
 * and it is the same kind of check the capture retry uses - the display power
 * state can read "on" while screencapture still gets nothing.
 */
async function tinyCapture(run: ProcessRunner, path: string) {
  return captureDesktop(path, { x: 0, y: 0, width: 1, height: 1 }, run);
}

export interface WakeDeps {
  run?: ProcessRunner;
  /** One tiny capture (screencapture in production), for the awake check. */
  capture?: (path: string) => Promise<StepResult>;
  platform?: () => string;
  /** Temp path for the check's capture. */
  checkPath?: () => string;
}

async function wake(deps: WakeDeps | undefined) {
  const platform = (deps?.platform ?? (() => process.platform))();
  if (!desktopCaptureSupported(platform)) {
    return { success: false as const, message: `Waking the display needs macOS (caffeinate and screencapture); it is not available on ${platform}.` };
  }
  const run = deps?.run ?? defaultRunner;
  const path = (deps?.checkPath ?? (() => join(tmpdir(), uniqueName(".png"))))();
  // The capture IS the ladder and the check: captureDesktop wakes -u, retries,
  // then -d -u, and only a capture that works says the display woke. No copy here.
  const capture = deps?.capture ?? ((p: string) => tinyCapture(run, p));
  const awake = await displayAwake(capture, path);
  try { rmSync(path, { force: true }); } catch { /* temp already gone */ }
  if (awake) return { success: true as const, message: "The display is awake." };
  return { success: false as const, message: `The display did not come awake. ${WAKE_HINT} ${SCREEN_RECORDING_HINT}` };
}

export const wakeCommand: CLICommand = {
  name: "wake",
  description: "Wake the display (bounded caffeinate ladder); exits non-zero if it stays asleep",
  inputSchema: WakeArgsSchema,
  execute: (args, deps) => wake(deps as WakeDeps | undefined),
  examples: ["use-code-cli wake"],
};
