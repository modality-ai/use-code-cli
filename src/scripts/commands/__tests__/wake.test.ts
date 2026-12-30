import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAFFEINATE_BIN as CAFFEINATE, SCREENCAPTURE_BIN as SCREENCAPTURE } from "../../../config/macos-bins";
import { WAKE_STEPS } from "../../../lib/wake";
import { wakeCommand, type WakeDeps } from "../wake";
import { named } from "../../../lib/__tests__/named-cases";

const [GENTLE, STRONG] = [[CAFFEINATE, ...WAKE_STEPS[0]!], [CAFFEINATE, ...WAKE_STEPS[1]!]];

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
  it("climbs the ladder one step at a time and stops as soon as a capture succeeds", async () => {
    await named("wakes once and checks; a display that is already awake stops there", async () => {
      const { calls, run: runner } = recorder({ shots: [0] });
      const r = await run({ run: runner, checkPath: () => "/tmp/wake-check.png" });
      expect(r).toEqual({ success: true, message: "The display is awake." });
      expect(caffeinates(calls)).toEqual([GENTLE]);
      expect(calls.filter((c) => c[0] === SCREENCAPTURE)).toHaveLength(1);
    });
    await named("walks the ladder in order: -u up front, then -u and -d -u, each followed by a capture", async () => {
      const { calls, run: runner } = recorder({ shots: [1, 1, 0] });
      const r = await run({ run: runner, checkPath: () => "/tmp/w.png" });
      expect(r.success).toBe(true);
      expect(caffeinates(calls)).toEqual([GENTLE, GENTLE, STRONG]);
      // Three captures: the first, the one after -u, and the one after -d -u.
      expect(calls.filter((c) => c[0] === SCREENCAPTURE)).toHaveLength(3);
    });
    await named("stops as soon as a capture succeeds: the first retry is enough", async () => {
      const { calls, run: runner } = recorder({ shots: [1, 0] });
      await run({ run: runner, checkPath: () => "/tmp/w.png" });
      // The retry succeeded: the stronger -d -u step never runs.
      expect(caffeinates(calls)).toEqual([GENTLE, GENTLE]);
      expect(calls.filter((c) => c[0] === SCREENCAPTURE)).toHaveLength(2);
    });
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
    expect(caffeinates(calls)).toEqual([GENTLE, GENTLE, STRONG]);
  });

  it("a capture error that is not sleep is reported as itself, not as a sleeping display", async () => {
    const { run: runner } = recorder();
    const capture = async () => ({ success: false as const, error: "screencapture failed (exit 1): not permitted" });
    const r = await run({ run: runner, capture, checkPath: () => "/tmp/w.png" });
    expect(r).toEqual({ success: false, message: "The awake check could not capture the screen: screencapture failed (exit 1): not permitted" });
  });

  it("a throwing caffeinate does not stop the ladder", async () => {
    const { calls, run: runner } = recorder({
      shots: [1, 1, 0],
      caffeinate: (cmd) => { if (cmd.includes("-d")) return Promise.reject(new Error("ENOENT")) as never; },
    });
    const r = await run({ run: runner, checkPath: () => "/tmp/w.png" });
    expect(r.success).toBe(true);
    expect(caffeinates(calls)).toEqual([GENTLE, GENTLE, STRONG]); // the last one threw
    expect(calls.filter((c) => c[0] === SCREENCAPTURE)).toHaveLength(3);
  });

  it("leaves no check capture behind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wake-"));
    try {
      const path = join(dir, "w.png");
      const capture = async (p: string) => { writeFileSync(p, "x"); return { success: true as const, path: p }; };
      expect((await run({ run: recorder().run, capture, checkPath: () => path })).success).toBe(true);
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
