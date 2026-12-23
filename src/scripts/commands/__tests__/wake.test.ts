import { describe, expect, it } from "bun:test";
import { WAKE_SECONDS, WAKE_STEPS } from "../../../lib/wake";
import { wakeCommand, type WakeDeps } from "../wake";

const CAFFEINATE = "/usr/bin/caffeinate";
const SCREENCAPTURE = "/usr/sbin/screencapture";

/**
 * A fake runner: records every process, never spawns one. `shots` decides the
 * screencapture outcomes in order (the last one repeats); caffeinate always
 * succeeds unless `caffeinate` says otherwise.
 */
function recorder(opts: { shots?: number[]; caffeinate?: (cmd: string[]) => void | Promise<never> } = {}) {
  const calls: string[][] = [];
  let taken = 0;
  const run = async (cmd: string[]) => {
    calls.push(cmd);
    if (cmd[0] === CAFFEINATE) {
      await opts.caffeinate?.(cmd);
      return { exitCode: 0, stderr: "" };
    }
    const shots = opts.shots ?? [0];
    const exitCode = shots[Math.min(taken++, shots.length - 1)]!;
    return { exitCode, stderr: exitCode === 0 ? "" : "could not create image from display\n" };
  };
  return { calls, run };
}

const caffeinates = (calls: string[][]) => calls.filter((c) => c[0] === CAFFEINATE);

function run(deps: WakeDeps) {
  return wakeCommand.execute!({}, deps) as Promise<any>;
}

describe("wake", () => {
  it("wakes once and checks; a display that is already awake stops there", async () => {
    const { calls, run: runner } = recorder({ shots: [0] });
    const r = await run({ run: runner, checkPath: () => "/tmp/wake-check.png" });
    expect(r).toEqual({ success: true, message: "The display is awake." });
    expect(caffeinates(calls)).toEqual([[CAFFEINATE, "-u", "-t", String(WAKE_SECONDS)]]);
    expect(calls.filter((c) => c[0] === SCREENCAPTURE)).toHaveLength(1);
  });

  it("walks the ladder in order: -u, a plain retry, then -d -u, each followed by a capture", async () => {
    const { calls, run: runner } = recorder({ shots: [1, 1, 0] });
    const r = await run({ run: runner, checkPath: () => "/tmp/w.png" });
    expect(r.success).toBe(true);
    expect(caffeinates(calls)).toEqual([
      [CAFFEINATE, "-u", "-t", String(WAKE_SECONDS)],
      [CAFFEINATE, ...WAKE_STEPS[0]!],
    ]);
    // Three captures: the first, the plain retry, and the one after -d -u.
    expect(calls.filter((c) => c[0] === SCREENCAPTURE)).toHaveLength(3);
  });

  it("stops as soon as a capture succeeds: the plain retry is enough", async () => {
    const { calls, run: runner } = recorder({ shots: [1, 0] });
    await run({ run: runner, checkPath: () => "/tmp/w.png" });
    // The retry succeeded: the stronger -d -u step never runs.
    expect(caffeinates(calls)).toEqual([[CAFFEINATE, "-u", "-t", String(WAKE_SECONDS)]]);
    expect(calls.filter((c) => c[0] === SCREENCAPTURE)).toHaveLength(2);
  });

  it("fails (non-zero) when the display never wakes, with a hint naming the causes", async () => {
    const { calls, run: runner } = recorder({ shots: [1] });
    const r = await run({ run: runner, checkPath: () => "/tmp/w.png" });
    expect(r.success).toBe(false);
    expect(r.message).toContain("did not come awake");
    expect(r.message).toContain("closed lid");
    expect(r.message).toContain("locked screen");
    expect(r.message).toContain("Screen Recording");
    // Every step was tried, in order.
    expect(caffeinates(calls)).toEqual([[CAFFEINATE, "-u", "-t", String(WAKE_SECONDS)], [CAFFEINATE, ...WAKE_STEPS[0]!]]);
  });

  it("a throwing caffeinate does not stop the ladder", async () => {
    const { calls, run: runner } = recorder({
      shots: [1, 0],
      caffeinate: (cmd) => { if (cmd.includes("-d")) return Promise.reject(new Error("ENOENT")) as never; },
    });
    const r = await run({ run: runner, checkPath: () => "/tmp/w.png" });
    expect(r.success).toBe(true);
    expect(calls.filter((c) => c[0] === SCREENCAPTURE)).toHaveLength(2);
  });

  it("is macOS only, and every wake is bounded (-t), so none outlives the command", async () => {
    const { calls, run: runner } = recorder();
    const r = await run({ run: runner, platform: () => "linux" });
    expect(r).toMatchObject({ success: false });
    expect(calls).toEqual([]);
    await run({ run: runner });
    for (const cmd of caffeinates(calls)) expect(cmd).toContain("-t");
  });
});
