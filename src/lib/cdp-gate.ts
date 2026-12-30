/**
 * Lets at most `limit` use-cdp-cli calls run at once. The rest wait here in
 * arrival order, and one that aborts while waiting never starts.
 *
 * Why: use-cdp-cli's daemon works through browser commands more or less one at
 * a time, and killing the CLI process does not take back a command the daemon
 * already has. So when calls pile up (several pickers, or a rescan over calls
 * still running), stale ones would hold up the one the user is waiting for.
 *
 * Measured 2026-12-26 (one eval takes ~0.5 s, process start included): after 8
 * stale calls aborted at 250 ms, a new call took 1.0 s with 3 slots and 2.4 s
 * without the gate. With no pile-up, as in normal typing, the gate changes
 * nothing. More than one slot, so a call's process can start up while the
 * daemon is busy with another.
 */
export interface CdpGate {
  /** Runs `task` once a slot is free; resolves `aborted()` instead if `signal` aborts before it starts. */
  run<T>(signal: AbortSignal | undefined, task: () => Promise<T>, aborted: () => T): Promise<T>;
  /** Slots in use and calls waiting (tests). */
  readonly active: number;
  readonly waiting: number;
}

export function createCdpGate(limit: number): CdpGate {
  let active = 0;
  const queue: Array<() => void> = [];

  /** Resolves true once a slot is handed over, false if `signal` aborts first. */
  const waitForSlot = (signal: AbortSignal | undefined) =>
    new Promise<boolean>((resolve) => {
      const onAbort = () => {
        queue.splice(queue.indexOf(takeSlot), 1);
        resolve(false);
      };
      const takeSlot = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      };
      queue.push(takeSlot);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

  /** The slot goes straight to the next waiter, so a newcomer cannot take it in between. */
  const releaseSlot = () => {
    const takeSlot = queue.shift();
    if (takeSlot) takeSlot();
    else active--;
  };

  return {
    get active() {
      return active;
    },
    get waiting() {
      return queue.length;
    },
    async run(signal, task, aborted) {
      if (signal?.aborted) return aborted();
      if (active < limit) active++;
      else if (!(await waitForSlot(signal))) return aborted();
      try {
        // It may have aborted just as the slot was handed over.
        return signal?.aborted ? aborted() : await task();
      } finally {
        releaseSlot();
      }
    },
  };
}
