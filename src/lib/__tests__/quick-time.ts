import { spyOn } from "bun:test";
import * as sse from "../sse";

/**
 * Ways for a test of the real code not to wait for its real periods. Each
 * returns what puts the real one back: call that in afterEach or a finally.
 */

/** Every Bun.sleep only lets others run: a loop looks again at once. */
export function quickSleep(): () => void {
  const before = Bun.sleep;
  Bun.sleep = () => before(0);
  return () => { Bun.sleep = before; };
}

/** Wait until `check` is true, looking again and again: for what a real process does in a few. */
export async function soon(check: () => boolean): Promise<void> {
  const limit = performance.now() + 2_000;
  while (!check()) {
    if (performance.now() > limit) throw new Error(`not in 2 s: ${check}`);
    await Bun.sleep(0);
  }
}

/** No waiting at all: a sleep only moves the clock, so what comes when is always the same. */
export function fakeTime(): () => void {
  const before = { sleep: Bun.sleep, now: Date.now };
  let now = Date.now();
  Date.now = () => now;
  Bun.sleep = (async (ms: number) => void (now += ms)) as typeof Bun.sleep;
  return () => { Bun.sleep = before.sleep; Date.now = before.now; };
}

/** The real clock, which `skip` moves ahead: for a limit that has to pass. */
export function skippingClock(): { skip: (ms: number) => void; restore: () => void } {
  const before = Date.now;
  let ahead = 0;
  Date.now = () => before() + ahead;
  return { skip: (ms) => void (ahead += ms), restore: () => { Date.now = before; } };
}

/**
 * Streams opened from now on poll every ms, without debounce or rate cap.
 * Pushes stay one at a time, as with the real periods: a poll that comes while
 * one is still being built is left out, and the next one follows at once.
 */
export function quickSse(): () => void {
  const real = sse.sseResponse;
  const spy = spyOn(sse, "sseResponse").mockImplementation((request, options) => {
    let busy = false;
    return real(request, {
      ...options,
      pollIntervalMs: 1,
      debounceMs: 0,
      minIntervalMs: 0,
      unchanged: (source) => busy || (options.unchanged?.(source) ?? false),
      payload: async () => {
        busy = true;
        try {
          return await options.payload();
        } catch (error) {
          busy = false;
          throw error;
        }
      },
      // Not async itself: the stream waits only for one that has to be waited for.
      extra: () => {
        const more = options.extra?.() ?? [];
        if (more instanceof Promise) return more.finally(() => { busy = false; });
        busy = false;
        return more;
      },
    });
  });
  return () => spy.mockRestore();
}
