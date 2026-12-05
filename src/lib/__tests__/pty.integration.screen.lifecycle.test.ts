import { Terminal } from "@xterm/headless";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getFinalScreen,
  getScreen,
  getScreenAsync,
  getScreenReplayBytesForTests,
  registerJob,
  setMaxScreenReplayBytesForTests,
  setScreenIdleTtlMs,
  spawnPty,
} from "../pty";

const testHome = mkdtempSync(join(tmpdir(), "pty-int-screen-life-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("getScreen integration (real PTY + xterm) - lifecycle", () => {
  it("bounds replay without shifting chunks (real PTY)", async () => {
    const previousReplayCap = setMaxScreenReplayBytesForTests(16 * 1024);
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf STARTMARK; i=0; while [ $i -lt 12 ]; do head -c 4096 /dev/zero | tr \"\\0\" \"0\"; i=$((i+1)); done; printf ENDMARK; sleep 1"],
      cols: 1000,
      rows: 2000,
    });
    const originalShift = Array.prototype.shift;
    let shifts = 0;
    Array.prototype.shift = function (this: unknown[]) {
      shifts++;
      return originalShift.call(this);
    };
    try {
      const jobId = await registerJob(proc);
      for (let i = 0; i < 400; i++) {
        if (getScreenReplayBytesForTests(jobId) >= 16 * 1024) break;
        await Bun.sleep(10);
      }
      expect(getScreenReplayBytesForTests(jobId)).toBeGreaterThan(0);
      expect(getScreenReplayBytesForTests(jobId)).toBeLessThanOrEqual(16 * 1024);
      let screen = "";
      for (let i = 0; i < 400; i++) {
        screen = getScreen(jobId) ?? "";
        if (screen.includes("ENDMARK")) break;
        await Bun.sleep(10);
      }
      expect(shifts).toBe(0);
      expect(screen).toContain("ENDMARK");
      expect(screen).not.toContain("STARTMARK");
      expect(screen.length).toBeLessThan(1.2 * 1024 * 1024);
    } finally {
      Array.prototype.shift = originalShift;
      setMaxScreenReplayBytesForTests(previousReplayCap);
      proc.kill();
      await proc.exited;
    }
  });

  it("disposes an idle screen and rebuilds it from retained output (real PTY)", async () => {
    const previousTtl = setScreenIdleTtlMs(50);
    const originalDispose = Terminal.prototype.dispose;
    let disposed = 0;
    Terminal.prototype.dispose = function () {
      disposed += 1;
      return originalDispose.call(this);
    };
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf 'first\\r\\n'; sleep 0.2; printf 'second\\r\\n'; sleep 0.5"],
    });
    try {
      const jobId = await registerJob(proc);
      let screen = "";
      for (let i = 0; i < 100; i++) {
        screen = getScreen(jobId) ?? "";
        if (screen.includes("first")) break;
        await Bun.sleep(10);
      }
      expect(screen).toContain("first");
      expect(disposed).toBe(0);
      for (let i = 0; i < 100 && disposed < 1; i++) {
        await Bun.sleep(10);
      }
      expect(disposed).toBeGreaterThanOrEqual(1);
      // The last frame survives disposal: an idle live job still renders.
      expect(await getScreenAsync(jobId, 500)).toContain("first");
      for (let i = 0; i < 200; i++) {
        screen = getScreen(jobId) ?? "";
        if (screen.includes("second")) break;
        await Bun.sleep(10);
      }
      expect(screen).toContain("first");
      expect(screen).toContain("second");
    } finally {
      Terminal.prototype.dispose = originalDispose;
      setScreenIdleTtlMs(previousTtl);
      proc.kill();
      await proc.exited;
    }
  });

  it("retains the final frame for a watchScreen job nobody read (real PTY)", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf 'instant\\r\\n'"],
    });
    const jobId = await registerJob(proc, undefined, { watchScreen: true });
    await proc.exited;
    let screen: string | null = null;
    for (let i = 0; i < 200; i++) {
      screen = getFinalScreen(jobId);
      if (screen !== null) break;
      await Bun.sleep(10);
    }
    expect(screen).toContain("instant");
  });

  it("disposes the terminal on exit (real PTY)", async () => {
    const originalDispose = Terminal.prototype.dispose;
    let disposed = 0;
    Terminal.prototype.dispose = function () {
      disposed += 1;
      return originalDispose.call(this);
    };
    try {
      const proc = spawnPty("unused", tmpdir(), undefined, { fast: true, argv: ["sleep", "0.05"] });
      const jobId = await registerJob(proc);
      getScreen(jobId);
      await proc.exited;
      for (let i = 0; i < 100 && disposed === 0; i++) {
        await Bun.sleep(10);
      }
      expect(disposed).toBeGreaterThan(0);
    } finally {
      Terminal.prototype.dispose = originalDispose;
    }
  });
});
