type TimerName = "setTimeout" | "setInterval" | "requestAnimationFrame";

/**
 * Hands the timers that one source file starts to `mine`, until the returned
 * function is called. The globals are shared by all test files of a run, so a
 * leftover timer of another file can start new ones at any moment: those go
 * straight to the real function.
 *
 * `file` is the end of the source file's path; the direct caller decides.
 */
export function takeTimersOf(
  file: string,
  name: TimerName,
  mine: (real: (...args: any[]) => any, ...args: any[]) => unknown,
): () => void {
  const globals = globalThis as any;
  const before = globals[name];
  // The test DOM has no animation frames: another file's call gets a timer.
  const real = before ?? ((run: (time: number) => void) => globals.setTimeout(() => run(0), 16));
  const stub = (...args: any[]) => {
    const at = { stack: "" };
    Error.captureStackTrace(at, stub);
    const caller = at.stack.split("\n").find((line) => /^\s+at /.test(line)) ?? "";
    return caller.includes(`${file}:`) ? mine(real, ...args) : real(...args);
  };
  globals[name] = stub;
  return () => { globals[name] = before; };
}
