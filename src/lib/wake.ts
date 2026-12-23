/**
 * Waking the display before a capture: a sleeping or off screen makes
 * screencapture fail ("could not create image from display").
 *
 * Every wake is bounded (-t) and awaited: nothing is left running. Nothing here
 * changes a system setting (no pmset, no sudo), presses a key or clicks, or
 * restarts a daemon - those could type into the user's apps or alter the system,
 * so they are deliberately not options.
 *
 * The honest check is a capture retry, never a guess: the ladder lives with the
 * capture code (withDisplayAwake in desktop-capture.ts), which calls wakeStep
 * between retries.
 */
import type { ProcessRunner, StepResult } from "./desktop-capture";
import { CAFFEINATE_BIN } from "../config/macos-bins";

/** How long the display stays awake for one capture: enough to take it, no longer. */
export const WAKE_SECONDS = 3;

/**
 * The wake ladder, tried in order only after a capture failed because the
 * display was asleep, and a plain retry of the capture also failed. Each step
 * is one bounded caffeinate (-t makes it exit on its own). -u declares user
 * activity (wakes the display); -d also keeps the display on for the retry.
 */
export const WAKE_STEPS: readonly (readonly string[])[] = [["-d", "-u", "-t", "5"]];

/**
 * Whether the display is really awake: take one tiny capture and see. A retry
 * of the capture is the most honest check - the display power state can read
 * "on" while screencapture still gets nothing.
 */
export async function displayAwake(capture: (path: string) => Promise<StepResult>, path: string): Promise<boolean> {
  try {
    return (await capture(path)).success;
  } catch {
    return false;
  }
}

/** What was tried when the screen would not wake; names only causes a user can act on. */
export const WAKE_HINT =
  "The display stayed asleep after caffeinate -u and caffeinate -d retries: a closed lid cannot be woken into a usable screen; a locked screen stays off until it is unlocked; otherwise check the display is on and that Screen Recording is granted.";

/** One ladder step. A missing or refusing caffeinate is not an error: the caller's check decides. */
export async function wakeStep(run: ProcessRunner, args: readonly string[]): Promise<void> {
  try {
    await run([CAFFEINATE_BIN, ...args]);
  } catch {
    // no caffeinate: the capture retry is still the honest check.
  }
}

/**
 * Wake the display once (caffeinate -u, bounded). Best effort on purpose: a
 * failed wake must not block a capture, which still succeeds when the screen
 * was already on.
 */
export async function wakeDisplay(run: ProcessRunner, seconds: number = WAKE_SECONDS): Promise<void> {
  await wakeStep(run, ["-u", "-t", String(seconds)]);
}
