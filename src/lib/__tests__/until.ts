import { act } from "reshow-unit";

/**
 * Wait until `check` stops throwing, for at most `limitMs`; then its own error
 * is thrown. For what the page does in a timer of its own, such as moving the
 * focus: on a busy machine that comes later than any short fixed wait.
 * Needs the real clock. The limit is well under a test's 5 seconds: a test
 * that runs into those takes the tests after it down too.
 */
export async function until(check: () => void, limitMs = 1_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    try {
      return check();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    await act(undefined, 10);
  }
}
