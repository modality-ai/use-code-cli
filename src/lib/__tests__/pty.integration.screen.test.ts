import { Terminal } from "@xterm/headless";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getControlTarget,
  getFinalScreen,
  getScreen,
  getScreenAsync,
  getScreenReplayBytesForTests,
  registerJob,
  resizeJobTerminal,
  setMaxScreenReplayBytesForTests,
  setScreenIdleTtlMs,
  spawnPty,
} from "../pty";

const testHome = mkdtempSync(join(tmpdir(), "pty-int-screen-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

// Tests that only touch their own PTY job run concurrently; the idle-TTL test
// changes module-wide state, so it stays serial.
describe("getScreen integration (real PTY + xterm) - render", () => {
  async function waitForScreen(jobId: string, text: string): Promise<string> {
    for (let i = 0; i < 100; i++) {
      const screen = getScreen(jobId);
      if (screen?.includes(text)) return screen;
      await Bun.sleep(2);
    }
    throw new Error(`screen did not contain ${text}`);
  }

  it.concurrent("returns the last rendered screen", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf 'ready\\r\\nsecond\\r\\n'; sleep 5"],
    });
    const jobId = await registerJob(proc);
    try {
      const screen = await waitForScreen(jobId, "second");
      expect(screen).toContain("ready");
      expect(screen.endsWith("second")).toBe(true);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it.concurrent("respects cols and rows", async () => {
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf '12345678901234567890'; sleep 5"],
      cols: 10,
      rows: 3,
    });
    const jobId = await registerJob(proc);
    try {
      const screen = await waitForScreen(jobId, "1234567890");
      for (const line of screen.split("\n")) expect(line.length).toBeLessThanOrEqual(10);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  async function waitForFullScreen(jobId: string, text: string): Promise<string> {
    let full = "";
    for (let i = 0; i < 200; i++) {
      full = (await getScreenAsync(jobId, 500, { full: true })) ?? "";
      if (full.includes(text)) return full;
      await Bun.sleep(2);
    }
    throw new Error(`full screen did not contain ${text}:\n${full}`);
  }

  it.concurrent("renders only the final page of a clear-and-redraw program (real PTY)", async () => {
    const script =
      "n=1; while [ $n -le 3 ]; do " +
      "printf '\\033[2J\\033[H'; " +
      "printf '=== TABLE %s ===\\r\\n' \"$n\"; " +
      "i=0; while [ $i -lt 50 ]; do printf 'row %s-%s\\r\\n' \"$n\" \"$i\"; i=$((i+1)); done; " +
      "n=$((n+1)); sleep 0.02; done; sleep 0.1";
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", script],
      cols: 80,
      rows: 40,
    });
    const jobId = await registerJob(proc);
    try {
      const full = await waitForFullScreen(jobId, "row 3-49");
      const headers = full.split("\n").filter((line) => line.startsWith("=== TABLE"));
      expect(headers).toEqual(["=== TABLE 3 ==="]);
      expect(full.split("\n")[0]).toBe("=== TABLE 3 ===");
      // The viewport keeps its last-40-rows semantics.
      const viewport = getScreen(jobId)!;
      expect(viewport).toContain("row 3-49");
      expect(viewport).not.toContain("=== TABLE 1 ===");
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it.concurrent("keeps the whole page for a static command with no clear (real PTY)", async () => {
    const script =
      "i=0; while [ $i -lt 63 ]; do printf 'static %s\\r\\n' \"$i\"; i=$((i+1)); done; sleep 0.1";
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", script],
      cols: 80,
      rows: 40,
    });
    const jobId = await registerJob(proc);
    try {
      const full = await waitForFullScreen(jobId, "static 62");
      const lines = full.split("\n");
      expect(lines[0]).toBe("static 0");
      expect(lines.length).toBe(63);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it.concurrent("resizes the headless screen with the PTY so a redraw uses the new width (real PTY)", async () => {
    // A TUI-like program: draw a 100-char token at 120 cols, then after SIGWINCH
    // (triggered by the PTY resize) clear and redraw that same token. At 80 cols
    // the token must wrap into 80+20; at the stale 120 cols it would stay on one line.
    const script = [
      "printf 'INITIAL\\r\\n'",
      // Print 100 chars with no newline so wrapping is purely width-driven.
      "i=0; while [ $i -lt 100 ]; do printf X; i=$((i+1)); done",
      // Wait for the attach-side resize to arrive as SIGWINCH, then redraw.
      "trap 'printf \"\\033[2J\\033[H\"; i=0; while [ $i -lt 100 ]; do printf X; i=$((i+1)); done; printf \"\\r\\nRESIZED\\r\\n\"' WINCH",
      // Sleep in short slices: a trapped signal is only handled between
      // foreground commands, so a single `sleep 5` would defer the trap to
      // the end of the wait instead of firing when the resize lands.
      "w=0; while [ $w -lt 500 ]; do sleep 0.01; w=$((w+1)); done",
    ].join("; ");
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", script],
      cols: 120,
      rows: 40,
    });
    const jobId = await registerJob(proc);
    try {
      await waitForScreen(jobId, "INITIAL");

      const control = await getControlTarget(jobId);
      expect(control).toBeDefined();
      const resized = await resizeJobTerminal(control!.controlPath, 80, 24);
      expect(resized).toEqual({ ok: true, statusCode: 200 });

      const screen = await waitForScreen(jobId, "RESIZED");
      const lines = screen.split("\n");
      // The 100-char token must be wrapped at the 80-col boundary.
      expect(lines[0]).toBe("X".repeat(80));
      expect(lines[1]).toBe("X".repeat(20));
      expect(lines).toContain("RESIZED");
      // No stale 120-col single-line rendering.
      expect(screen).not.toContain("X".repeat(100));
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  it("keeps resized dimensions after idle disposal rebuild (real PTY)", async () => {
    const { setScreenIdleTtlMs } = await import("../pty");
    const previousTtl = setScreenIdleTtlMs(5);
    // First draw happens at 120 cols. After resize to 80 + SIGWINCH the trap
    // redraws the same 100-char token; then we let the screen go idle so the
    // terminal is disposed and rebuilt from replay. The rebuilt frame must
    // still render at 80 cols.
    const script = [
      "printf 'INITIAL\\r\\n'",
      "i=0; while [ $i -lt 100 ]; do printf Z; i=$((i+1)); done",
      "trap 'printf \"\\033[2J\\033[H\"; i=0; while [ $i -lt 100 ]; do printf Z; i=$((i+1)); done; printf \"\\r\\nRESIZED\\r\\n\"' WINCH",
      // Short sleeps so the WINCH trap is handled promptly, not after a long
      // foreground sleep returns.
      "w=0; while [ $w -lt 500 ]; do sleep 0.01; w=$((w+1)); done",
    ].join("; ");
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", script],
      cols: 120,
      rows: 40,
    });
    const jobId = await registerJob(proc);
    try {
      await waitForScreen(jobId, "INITIAL");
      const control = await getControlTarget(jobId);
      expect(control).toBeDefined();
      const resized = await resizeJobTerminal(control!.controlPath, 80, 24);
      expect(resized).toEqual({ ok: true, statusCode: 200 });

      const beforeDispose = await waitForScreen(jobId, "RESIZED");
      expect(beforeDispose.split("\n")[0]).toBe("Z".repeat(80));

      // Let idle TTL dispose the xterm instance, then force a rebuild.
      await Bun.sleep(15);
      // The rebuild replays buffered writes asynchronously; the async reader
      // waits for them, the synchronous one would see the empty pre-replay grid.
      const rebuilt = (await getScreenAsync(jobId, 500)) ?? "";
      const lines = rebuilt.split("\n");
      expect(lines[0]).toBe("Z".repeat(80));
      expect(lines[1]).toBe("Z".repeat(20));
      expect(rebuilt).not.toContain("Z".repeat(100));
    } finally {
      setScreenIdleTtlMs(previousTtl);
      proc.kill();
      await proc.exited;
    }
  });
});

describe("getScreen integration (real PTY + xterm) - lifecycle", () => {
  it("bounds replay without shifting chunks (real PTY)", async () => {
    const replayCap = 4 * 1024;
    const previousReplayCap = setMaxScreenReplayBytesForTests(replayCap);
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf STARTMARK; i=0; while [ $i -lt 12 ]; do head -c 1024 /dev/zero | tr \"\\0\" \"0\"; i=$((i+1)); done; printf ENDMARK; sleep 1"],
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
        if (getScreenReplayBytesForTests(jobId) >= replayCap) break;
        await Bun.sleep(2);
      }
      expect(getScreenReplayBytesForTests(jobId)).toBeGreaterThan(0);
      expect(getScreenReplayBytesForTests(jobId)).toBeLessThanOrEqual(replayCap);
      let screen = "";
      for (let i = 0; i < 400; i++) {
        screen = getScreen(jobId) ?? "";
        if (screen.includes("ENDMARK")) break;
        await Bun.sleep(2);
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
    const previousTtl = setScreenIdleTtlMs(10);
    const originalDispose = Terminal.prototype.dispose;
    let disposed = 0;
    Terminal.prototype.dispose = function () {
      disposed += 1;
      return originalDispose.call(this);
    };
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", "printf 'first\\r\\n'; sleep 0.03; printf 'second\\r\\n'; sleep 5"],
    });
    try {
      const jobId = await registerJob(proc);
      let screen = "";
      for (let i = 0; i < 100; i++) {
        screen = getScreen(jobId) ?? "";
        if (screen.includes("first")) break;
        await Bun.sleep(2);
      }
      expect(screen).toContain("first");
      expect(disposed).toBe(0);
      for (let i = 0; i < 100 && disposed < 1; i++) {
        await Bun.sleep(2);
      }
      expect(disposed).toBeGreaterThanOrEqual(1);
      // The last frame survives disposal: an idle live job still renders.
      expect(await getScreenAsync(jobId, 500)).toContain("first");
      for (let i = 0; i < 200; i++) {
        screen = getScreen(jobId) ?? "";
        if (screen.includes("second")) break;
        await Bun.sleep(2);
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

  it("rebuilds the final page from replay after an idle disposal (real PTY)", async () => {
    const previousTtl = setScreenIdleTtlMs(10);
    const originalDispose = Terminal.prototype.dispose;
    let disposed = 0;
    Terminal.prototype.dispose = function () {
      disposed += 1;
      return originalDispose.call(this);
    };
    const script =
      "n=1; while [ $n -le 3 ]; do " +
      "printf '\\033[2J\\033[H'; " +
      "printf '=== TABLE %s ===\\r\\n' \"$n\"; " +
      "i=0; while [ $i -lt 50 ]; do printf 'row %s-%s\\r\\n' \"$n\" \"$i\"; i=$((i+1)); done; " +
      "n=$((n+1)); done; sleep 0.3";
    const proc = spawnPty("unused", tmpdir(), undefined, {
      fast: true,
      argv: ["sh", "-c", script],
      cols: 80,
      rows: 40,
    });
    try {
      const jobId = await registerJob(proc);
      const readFull = async (): Promise<string> => {
        let full = "";
        for (let i = 0; i < 200; i++) {
          full = (await getScreenAsync(jobId, 500, { full: true })) ?? "";
          if (full.includes("row 3-49")) return full;
          await Bun.sleep(2);
        }
        throw new Error(`full screen did not contain row 3-49:\n${full}`);
      };

      const first = await readFull();
      expect(first.split("\n")[0]).toBe("=== TABLE 3 ===");
      expect(first.split("\n").filter((line) => line.startsWith("=== TABLE"))).toHaveLength(1);

      for (let i = 0; i < 200 && disposed === 0; i++) await Bun.sleep(2);
      expect(disposed).toBeGreaterThanOrEqual(1);

      const rebuilt = await readFull();
      expect(rebuilt.split("\n")[0]).toBe("=== TABLE 3 ===");
      expect(rebuilt.split("\n").filter((line) => line.startsWith("=== TABLE"))).toHaveLength(1);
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
      await Bun.sleep(2);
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
      const proc = spawnPty("unused", tmpdir(), undefined, { fast: true, argv: ["sleep", "0.02"] });
      const jobId = await registerJob(proc);
      getScreen(jobId);
      await proc.exited;
      for (let i = 0; i < 100 && disposed === 0; i++) {
        await Bun.sleep(2);
      }
      expect(disposed).toBeGreaterThan(0);
    } finally {
      Terminal.prototype.dispose = originalDispose;
    }
  });
});
