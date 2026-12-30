import { Terminal } from "@xterm/headless";
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearFinalScreensForTests,
  getControlTarget,
  getFinalScreen,
  getScreen,
  getScreenAsync,
  getScreenReplayBytesForTests,
  registerJob,
  resizeJobTerminal,
  setBunSpawnForTests,
  setMaxScreenReplayBytesForTests,
  setScreenIdleTtlMs,
  spawnPty,
} from "../pty";
import type { PtyProc } from "../pty";
import { named } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

/**
 * The headless screen (real xterm) fed by a SCRIPTED process: each case emits
 * the bytes a program would write, through the same terminal.data callback
 * Bun's PTY calls. No shell or PTY is spawned, so a case takes milliseconds;
 * the real PTY path is covered by pty.integration*.test.ts.
 */
const testHome = mkdtempSync(join(tmpdir(), "pty-screen-"));
const originalHome = process.env.HOME;
testEnv.set("HOME", testHome);

afterAll(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(testHome, { recursive: true, force: true });
});

afterEach(() => {
  setBunSpawnForTests(undefined);
  clearFinalScreensForTests();
});

interface Scripted {
  proc: PtyProc;
  /** Write program output, as the PTY would deliver it. */
  emit: (text: string) => void;
  /** End the program with an exit code. */
  exit: (code?: number) => void;
}

let nextPid = 70000;

/**
 * spawnPty with a scripted process. onResize stands in for the program's
 * SIGWINCH handler: it runs when the PTY is resized, after the screen is.
 */
function spawnScripted(opts: { cols?: number; rows?: number; onResize?: (s: Scripted) => void } = {}): Scripted {
  let data: ((terminal: unknown, chunk: Uint8Array) => void) | undefined;
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const encoder = new TextEncoder();
  const scripted = {} as Scripted;
  const fake = {
    pid: ++nextPid,
    exitCode: null as number | null,
    exited,
    terminal: {
      write() {},
      unref() {},
      resize() {
        opts.onResize?.(scripted);
      },
    },
    kill() {
      scripted.exit(1);
    },
    unref() {},
  };
  setBunSpawnForTests((_argv: string[], options: { terminal: { data: typeof data } }) => {
    data = options.terminal.data;
    return fake;
  });
  const proc = spawnPty("unused", tmpdir(), undefined, {
    fast: true,
    argv: ["scripted"],
    cols: opts.cols,
    rows: opts.rows,
  });
  scripted.proc = proc;
  scripted.emit = (text) => data?.(fake.terminal, encoder.encode(text));
  scripted.exit = (code = 0) => {
    if (fake.exitCode !== null) return;
    fake.exitCode = code;
    resolveExit(code);
  };
  return scripted;
}

/** Program output: a clear-and-redraw TUI drawing table n. */
const table = (n: number) =>
  `\x1b[2J\x1b[H=== TABLE ${n} ===\r\n` + Array.from({ length: 50 }, (_, i) => `row ${n}-${i}\r\n`).join("");

/** A 100-char token, then a redraw of the same token marked RESIZED on resize. */
const token = (ch: string) => ch.repeat(100);
const redrawOnResize = (ch: string) => (s: Scripted) => s.emit(`\x1b[2J\x1b[H${token(ch)}\r\nRESIZED\r\n`);

/** Count Terminal disposals for the duration of a case. */
function countDisposals(): { count: () => number; restore: () => void } {
  const originalDispose = Terminal.prototype.dispose;
  let disposed = 0;
  Terminal.prototype.dispose = function () {
    disposed += 1;
    return originalDispose.call(this);
  };
  return { count: () => disposed, restore: () => (Terminal.prototype.dispose = originalDispose) };
}

async function waitForScreen(jobId: string, text: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const screen = getScreen(jobId);
    if (screen?.includes(text)) return screen;
    await Bun.sleep(1);
  }
  throw new Error(`screen did not contain ${text}`);
}

async function waitForFullScreen(jobId: string, text: string): Promise<string> {
  let full = "";
  for (let i = 0; i < 100; i++) {
    full = (await getScreenAsync(jobId, 500, { full: true })) ?? "";
    if (full.includes(text)) return full;
    await Bun.sleep(1);
  }
  throw new Error(`full screen did not contain ${text}:\n${full}`);
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(1);
}

describe("getScreen (scripted program + real xterm) - render", () => {
  it("returns the last rendered screen, no wider than its cols", async () => {
    await named("returns the last rendered screen", async () => {
      const s = spawnScripted();
      const jobId = await registerJob(s.proc);
      s.emit("ready\r\nsecond\r\n");
      try {
        const screen = await waitForScreen(jobId, "second");
        expect(screen).toContain("ready");
        expect(screen.endsWith("second")).toBe(true);
      } finally {
        s.exit();
      }
    });
    await named("respects cols and rows", async () => {
      const s = spawnScripted({ cols: 10, rows: 3 });
      const jobId = await registerJob(s.proc);
      s.emit("12345678901234567890");
      try {
        const screen = await waitForScreen(jobId, "1234567890");
        for (const line of screen.split("\n")) expect(line.length).toBeLessThanOrEqual(10);
      } finally {
        s.exit();
      }
    });
  });

  it("keeps the whole page since the last clear", async () => {
    await named("renders only the final page of a clear-and-redraw program", async () => {
      const s = spawnScripted({ cols: 80, rows: 40 });
      const jobId = await registerJob(s.proc);
      for (const n of [1, 2, 3]) s.emit(table(n));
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
        s.exit();
      }
    });
    await named("keeps the whole page for a static command with no clear", async () => {
      const s = spawnScripted({ cols: 80, rows: 40 });
      const jobId = await registerJob(s.proc);
      s.emit(Array.from({ length: 63 }, (_, i) => `static ${i}\r\n`).join(""));
      try {
        const full = await waitForFullScreen(jobId, "static 62");
        const lines = full.split("\n");
        expect(lines[0]).toBe("static 0");
        expect(lines.length).toBe(63);
      } finally {
        s.exit();
      }
    });
  });

  it("resizes the headless screen with the PTY so a redraw uses the new width", async () => {
    // A TUI-like program: a 100-char token at 120 cols, redrawn on resize. At
    // 80 cols the token must wrap into 80+20; at a stale 120 it stays on one line.
    const s = spawnScripted({ cols: 120, rows: 40, onResize: redrawOnResize("X") });
    const jobId = await registerJob(s.proc);
    s.emit(`INITIAL\r\n${token("X")}`);
    try {
      await waitForScreen(jobId, "INITIAL");

      const control = await getControlTarget(jobId);
      expect(control).toBeDefined();
      const resized = await resizeJobTerminal(control!.controlPath, 80, 24);
      expect(resized).toEqual({ ok: true, statusCode: 200 });

      const screen = await waitForScreen(jobId, "RESIZED");
      const lines = screen.split("\n");
      expect(lines[0]).toBe("X".repeat(80));
      expect(lines[1]).toBe("X".repeat(20));
      expect(lines).toContain("RESIZED");
      expect(screen).not.toContain(token("X"));
    } finally {
      s.exit();
    }
  });

  it("keeps resized dimensions after idle disposal rebuild", async () => {
    // Not shorter: a TTL below xterm's parse time disposes the rebuilt screen
    // again while getScreenAsync waits on its replay.
    const previousTtl = setScreenIdleTtlMs(5);
    const disposals = countDisposals();
    // Draw at 120 cols, resize to 80 (the program redraws), then let the screen
    // go idle so it is disposed and rebuilt from replay: still 80 cols.
    const s = spawnScripted({ cols: 120, rows: 40, onResize: redrawOnResize("Z") });
    const jobId = await registerJob(s.proc);
    s.emit(`INITIAL\r\n${token("Z")}`);
    try {
      await waitForScreen(jobId, "INITIAL");
      const control = await getControlTarget(jobId);
      expect(control).toBeDefined();
      const resized = await resizeJobTerminal(control!.controlPath, 80, 24);
      expect(resized).toEqual({ ok: true, statusCode: 200 });

      const beforeDispose = await waitForScreen(jobId, "RESIZED");
      expect(beforeDispose.split("\n")[0]).toBe("Z".repeat(80));

      // Let the idle TTL dispose the xterm instance, then force a rebuild.
      await until(() => disposals.count() > 0);
      expect(disposals.count()).toBeGreaterThan(0);
      // The rebuild replays buffered writes asynchronously; the async reader
      // waits for them, the synchronous one would see the empty pre-replay grid.
      const rebuilt = (await getScreenAsync(jobId, 500)) ?? "";
      const lines = rebuilt.split("\n");
      expect(lines[0]).toBe("Z".repeat(80));
      expect(lines[1]).toBe("Z".repeat(20));
      expect(rebuilt).not.toContain(token("Z"));
    } finally {
      disposals.restore();
      setScreenIdleTtlMs(previousTtl);
      s.exit();
    }
  });
});

describe("getScreen (scripted program + real xterm) - lifecycle", () => {
  it("bounds replay without shifting chunks", async () => {
    const replayCap = 4 * 1024;
    const previousReplayCap = setMaxScreenReplayBytesForTests(replayCap);
    // 12 KiB at 1000 cols is 13 lines: all on screen, so only the replay cap drops STARTMARK.
    const s = spawnScripted({ cols: 1000, rows: 40 });
    const jobId = await registerJob(s.proc);
    const originalShift = Array.prototype.shift;
    let shifts = 0;
    Array.prototype.shift = function (this: unknown[]) {
      shifts++;
      return originalShift.call(this);
    };
    try {
      // Nobody has read the screen yet, so every chunk lands in the replay.
      s.emit("STARTMARK");
      for (let i = 0; i < 12; i++) s.emit("0".repeat(1024));
      s.emit("ENDMARK");
      expect(getScreenReplayBytesForTests(jobId)).toBeGreaterThan(0);
      expect(getScreenReplayBytesForTests(jobId)).toBeLessThanOrEqual(replayCap);
      const screen = await waitForScreen(jobId, "ENDMARK");
      expect(shifts).toBe(0);
      expect(screen).not.toContain("STARTMARK");
      expect(screen.length).toBeLessThan(1.2 * 1024 * 1024);
    } finally {
      Array.prototype.shift = originalShift;
      setMaxScreenReplayBytesForTests(previousReplayCap);
      s.exit();
    }
  });

  it("disposes an idle screen and rebuilds it from retained output", async () => {
    const previousTtl = setScreenIdleTtlMs(10);
    const disposals = countDisposals();
    const s = spawnScripted();
    try {
      const jobId = await registerJob(s.proc);
      s.emit("first\r\n");
      expect(await waitForScreen(jobId, "first")).toContain("first");
      expect(disposals.count()).toBe(0);
      await until(() => disposals.count() >= 1);
      expect(disposals.count()).toBeGreaterThanOrEqual(1);
      // The last frame survives disposal: an idle live job still renders.
      expect(await getScreenAsync(jobId, 500)).toContain("first");
      // Output arriving after the rebuild lands on the same screen.
      s.emit("second\r\n");
      const screen = await waitForScreen(jobId, "second");
      expect(screen).toContain("first");
      expect(screen).toContain("second");
    } finally {
      disposals.restore();
      setScreenIdleTtlMs(previousTtl);
      s.exit();
    }
  });

  it("rebuilds the final page from replay after an idle disposal", async () => {
    const previousTtl = setScreenIdleTtlMs(5);
    const disposals = countDisposals();
    const s = spawnScripted({ cols: 80, rows: 40 });
    try {
      const jobId = await registerJob(s.proc);
      for (const n of [1, 2, 3]) s.emit(table(n));

      const first = await waitForFullScreen(jobId, "row 3-49");
      expect(first.split("\n")[0]).toBe("=== TABLE 3 ===");
      expect(first.split("\n").filter((line) => line.startsWith("=== TABLE"))).toHaveLength(1);

      await until(() => disposals.count() > 0);
      expect(disposals.count()).toBeGreaterThanOrEqual(1);

      const rebuilt = await waitForFullScreen(jobId, "row 3-49");
      expect(rebuilt.split("\n")[0]).toBe("=== TABLE 3 ===");
      expect(rebuilt.split("\n").filter((line) => line.startsWith("=== TABLE"))).toHaveLength(1);
    } finally {
      disposals.restore();
      setScreenIdleTtlMs(previousTtl);
      s.exit();
    }
  });

  it("retains the final frame for a watchScreen job nobody read", async () => {
    const s = spawnScripted();
    const jobId = await registerJob(s.proc, undefined, { watchScreen: true });
    s.emit("instant\r\n");
    s.exit(0);
    let screen: string | null = null;
    for (let i = 0; i < 100 && screen === null; i++) {
      screen = getFinalScreen(jobId);
      if (screen === null) await Bun.sleep(1);
    }
    expect(screen).toContain("instant");
  });

  it("disposes the terminal on exit", async () => {
    const disposals = countDisposals();
    try {
      const s = spawnScripted();
      const jobId = await registerJob(s.proc);
      getScreen(jobId);
      s.exit(0);
      await until(() => disposals.count() > 0);
      expect(disposals.count()).toBeGreaterThan(0);
    } finally {
      disposals.restore();
    }
  });
});
