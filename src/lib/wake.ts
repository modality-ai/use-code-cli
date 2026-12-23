/**
 * Waking the display when a capture finds it asleep: a sleeping or off screen
 * makes screencapture fail ("could not create image from display").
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
import type { ProcessRunner } from "./desktop-capture";
import { CAFFEINATE_BIN } from "../config/macos-bins";

/**
 * The wake ladder, tried in order only after a capture failed because the
 * display was asleep. Each step is one bounded caffeinate, and an awaited
 * caffeinate -t N blocks for all N seconds, so the timeouts double as the
 * settle time before the retry and are kept short. -u declares user activity
 * (wakes the display); -d also holds it on while the step runs.
 */
export const WAKE_STEPS: readonly (readonly string[])[] = [
  ["-u", "-t", "1"],
  ["-d", "-u", "-t", "2"],
];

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
