import { z } from "zod";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import type { CLICommand } from "modality-cli-kit";
import { captureDesktop, defaultRunner, desktopCaptureSupported, isDisplayAsleepError, type ProcessRunner, type StepResult } from "../../lib/desktop-capture";
import { wakeStep, WAKE_STEPS } from "../../lib/wake";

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

async function checkCapture(capture: (path: string) => Promise<StepResult>, path: string): Promise<StepResult> {
  try {
    return await capture(path);
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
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
  // Asked to wake, so wake up front even if the screen is on (captures only
  // wake on failure). captureDesktop then walks the ladder if it still sleeps.
  await wakeStep(run, WAKE_STEPS[0]!);
  const capture = deps?.capture ?? ((p: string) => tinyCapture(run, p));
  const shot = await checkCapture(capture, path);
  try { rmSync(path, { force: true }); } catch { /* temp already gone */ }
  if (shot.success) return { success: true as const, message: "The display is awake." };
  // captureDesktop's error already carries the Screen Recording and wake hints.
  const lead = isDisplayAsleepError(shot.error) ? "The display did not come awake" : "The awake check could not capture the screen";
  return { success: false as const, message: `${lead}: ${shot.error}` };
}

export const wakeCommand: CLICommand = {
  name: "wake",
  description: "Wake the display (bounded caffeinate ladder); exits non-zero if it stays asleep",
  inputSchema: WakeArgsSchema,
  execute: (args, deps) => wake(deps as WakeDeps | undefined),
  examples: ["use-code-cli wake"],
};
