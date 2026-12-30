import { afterAll, describe, expect, it } from "bun:test";
import { CAFFEINATE_BIN, SCREENCAPTURE_BIN, SIPS_BIN, SWIFTC_BIN } from "../../config/macos-bins";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapturedRun } from "../desktop-capture";
import type { DisplaySpaces } from "../desktop-spaces";
import {
  captureWindow,
  ensureWindowHelper,
  HELPER_HASH,
  isBlankGrid,
  listWindows,
  parseWindowList,
  SEE_WINDOWS_MAIN_SWIFT,
  spaceWindows,
  SWIFTC_MISSING,
  windowsOnSpace,
  type WindowHelperDeps,
  type WindowList,
} from "../desktop-windows";
import { SPACE_MAP_SWIFT } from "../space-map-swift";
import { named } from "./named-cases";

// Every process (swiftc, the helper) is a fake: nothing is compiled, listed or captured.
// The state dir is a temp dir, never ~/.use-code-cli.
const home = mkdtempSync(join(tmpdir(), "see-windows-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function fakeHelper(answers: { swiftc?: CapturedRun; list?: CapturedRun; capture?: CapturedRun; partialOnFailure?: boolean } = {}, built = false) {
  const files = new Set<string>();
  const written = new Map<string, string>();
  const cmds: string[][] = [];
  const bin = join(home, "bin", `see-windows-${HELPER_HASH}`);
  if (built) files.add(bin);
  const deps: WindowHelperDeps = {
    stateDir: () => home,
    exists: (p) => files.has(p),
    mkdir: () => {},
    write: (p, t) => { written.set(p, t); },
    rename: (from, to) => { files.delete(from); files.add(to); },
    run: async (cmd) => {
      cmds.push(cmd);
      if (cmd[0] === SWIFTC_BIN) {
        const r = answers.swiftc ?? { exitCode: 0, stdout: "", stderr: "" };
        // swiftc links to its -o path; a failed or killed link may still leave a file there.
        if (r.exitCode === 0 || answers.partialOnFailure) files.add(cmd[3]!);
        return r;
      }
      if (cmd[1] === "list") return answers.list ?? { exitCode: 0, stdout: '{"ok":true,"windows":[]}', stderr: "" };
      return answers.capture ?? { exitCode: 0, stdout: '{"ok":true,"width":10,"height":10}', stderr: "" };
    },
  };
  return { deps, cmds, written, bin };
}

const win = (id: number, spaces: number[] | null, extra: object = {}) => ({ id, app: "App", title: "T", frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: false, ...(spaces ? { spaces } : {}), ...extra });

describe("the Swift sources", () => {
  it("the private SkyLight symbols live only in the space-map module, and the helper never fakes success", () => {
    expect(SPACE_MAP_SWIFT).toContain("SLSCopySpacesForWindows");
    expect(SEE_WINDOWS_MAIN_SWIFT).not.toContain("SLSCopySpacesForWindows");
    // The helper only lists; capturing is screencapture -l (ScreenCaptureKit failed with -3811 off screen).
    expect(SEE_WINDOWS_MAIN_SWIFT).not.toContain("ScreenCaptureKit");
    // No string interpolation leaked through the JS template (it would be silently mangled).
    expect(SEE_WINDOWS_MAIN_SWIFT).not.toContain("\\(");
  });
});

describe("parseWindowList / windowsOnSpace", () => {
  it("keeps well-formed windows; spaces null when the mapping is unavailable", () => {
    const list = parseWindowList(JSON.stringify({ ok: true, windows: [win(1, [570]), win(2, null), { id: "x" }], mappingError: "SLSCopySpacesForWindows is not available on this macOS" }))!;
    expect(list.windows.map((w) => [w.id, w.spaces])).toEqual([[1, [570]], [2, null]]);
    expect(list.mappingError).toBe("SLSCopySpacesForWindows is not available on this macOS");
    for (const junk of ["", "nope", '{"ok":false}', '{"ok":true}']) expect(parseWindowList(junk)).toBeNull();
  });

  it("windowsOnSpace filters by ManagedSpaceID, and refuses to guess when the mapping is unavailable", () => {
    const list: WindowList = { windows: [win(1, [4]), win(2, [570]), win(3, [570, 4])] as never, mappingError: null };
    expect(windowsOnSpace(list, 570)).toMatchObject({ success: true, windows: [{ id: 2 }, { id: 3 }] });
    expect(windowsOnSpace({ ...list, mappingError: "gone" }, 570)).toEqual({ success: false, error: "gone" });
  });

});

describe("ensureWindowHelper (compiled once per source hash, in the state dir)", () => {
  it("compiles both Swift files into the state dir's bin, once", async () => {
    const f = fakeHelper();
    expect(await ensureWindowHelper(f.deps)).toEqual({ ok: true, path: f.bin });
    expect(f.cmds).toHaveLength(1);
    // Linked to a temp name, renamed into place only after swiftc succeeds.
    expect(f.cmds[0]!.slice(0, 4)).toEqual([SWIFTC_BIN, "-O", "-o", `${f.bin}.partial-${process.pid}`]);
    expect([...f.written.values()]).toEqual([SEE_WINDOWS_MAIN_SWIFT, SPACE_MAP_SWIFT]);
    expect(await ensureWindowHelper(f.deps)).toEqual({ ok: true, path: f.bin });
    expect(f.cmds).toHaveLength(1);
  });

  it("no compiler: a plain-English install hint; a compile error: its first line", async () => {
    const missing = fakeHelper({ swiftc: { exitCode: -1, stdout: "", stderr: `ENOENT: no such file or directory, posix_spawn '${SWIFTC_BIN}'` } });
    expect(await ensureWindowHelper(missing.deps)).toEqual({ ok: false, error: SWIFTC_MISSING });
    const broken = fakeHelper({ swiftc: { exitCode: 1, stdout: "", stderr: "\nmain.swift:3:1: error: cannot find 'X' in scope\n" } });
    expect(await ensureWindowHelper(broken.deps)).toEqual({ ok: false, error: "The window capture helper did not build: main.swift:3:1: error: cannot find 'X' in scope" });
  });

  it("a failed link that leaves a partial file is never trusted as the helper: the next call compiles again", async () => {
    const f = fakeHelper({ swiftc: { exitCode: 1, stdout: "", stderr: "ld: killed" }, partialOnFailure: true });
    expect(await ensureWindowHelper(f.deps)).toEqual({ ok: false, error: "The window capture helper did not build: ld: killed" });
    expect(f.deps.exists(f.bin)).toBe(false);
    await ensureWindowHelper(f.deps);
    expect(f.cmds.filter((c) => c[0] === SWIFTC_BIN)).toHaveLength(2);
  });
});

describe("listWindows / captureWindow through the helper", () => {
  it("lists through the built helper; an unreadable answer is a clear failure", async () => {
    const ok = fakeHelper({ list: { exitCode: 0, stdout: JSON.stringify({ ok: true, windows: [win(7, [570])] }), stderr: "" } }, true);
    const r = await listWindows(ok.deps);
    expect(r).toMatchObject({ success: true, list: { windows: [{ id: 7 }], mappingError: null } });
    expect(ok.cmds).toEqual([[ok.bin, "list"]]);
    const bad = fakeHelper({ list: { exitCode: 1, stdout: "", stderr: "dyld: crash" } }, true);
    expect(await listWindows(bad.deps)).toEqual({ success: false, error: "The window list could not be read: dyld: crash" });
  });

  /** A solid or striped 24-bit BMP, as sips writes for the blank check. */
  function bmp(striped: boolean): Uint8Array {
    const w = 32, h = 20, stride = Math.ceil((w * 3) / 4) * 4;
    const b = Buffer.alloc(54 + stride * h, 128);
    b.fill(0, 0, 54);
    b.write("BM", 0, "ascii");
    b.writeUInt32LE(54, 10);
    b.writeUInt32LE(40, 14);
    b.writeInt32LE(w, 18);
    b.writeInt32LE(h, 22);
    b.writeUInt16LE(24, 28);
    if (striped) for (let y = 0; y < h; y += 2) b.fill(0, 54 + y * stride, 54 + (y + 1) * stride);
    return b;
  }
  function captureDeps(opts: { shot?: CapturedRun; shots?: CapturedRun[]; wake?: CapturedRun; striped?: boolean } = {}) {
    const cmds: string[][] = [];
    let taken = 0;
    return {
      cmds,
      deps: {
        run: async (cmd: string[]) => {
          cmds.push(cmd);
          if (cmd[0] === SCREENCAPTURE_BIN) return opts.shots?.[taken++] ?? opts.shot ?? { exitCode: 0, stdout: "", stderr: "" };
          if (cmd[0] === CAFFEINATE_BIN) return opts.wake ?? { exitCode: 0, stdout: "", stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        readFile: async () => bmp(opts.striped ?? true),
      },
    };
  }

  it("captures one window with screencapture -l (silent, no shadow), checked for content", async () => {
    const c = captureDeps();
    expect(await captureWindow(501, "/tmp/w.png", c.deps)).toEqual({ success: true, path: "/tmp/w.png" });
    // No wake when the capture works: an awaited caffeinate blocks for its -t.
    expect(c.cmds[0]).toEqual([SCREENCAPTURE_BIN, "-x", "-o", "-l", "501", "/tmp/w.png"]);
    expect(c.cmds[1]![0]).toBe(SIPS_BIN);
  });

  it("an asleep display walks the wake ladder until a capture succeeds, else the first error comes back", async () => {
    await named("a wake that fails does not stop the window capture retry", async () => {
      const c = captureDeps({
        wake: { exitCode: 1, stdout: "", stderr: "caffeinate: not allowed" },
        shots: [{ exitCode: 1, stdout: "", stderr: "could not create image from display\n" }, { exitCode: 0, stdout: "", stderr: "" }],
      });
      expect(await captureWindow(501, "/tmp/w.png", c.deps)).toEqual({ success: true, path: "/tmp/w.png" });
      expect(c.cmds.map((cmd) => cmd[0])).toEqual([SCREENCAPTURE_BIN, CAFFEINATE_BIN, SCREENCAPTURE_BIN, SIPS_BIN]);
    });
    await named("retries the window capture after a display-asleep error, and stops when it succeeds", async () => {
      const c = captureDeps({
        shots: [
          { exitCode: 1, stdout: "", stderr: "could not create image from display\n" },
          { exitCode: 0, stdout: "", stderr: "" },
        ],
      });
      expect(await captureWindow(501, "/tmp/w.png", c.deps)).toEqual({ success: true, path: "/tmp/w.png" });
      expect(c.cmds.map((cmd) => cmd[0])).toEqual([
        SCREENCAPTURE_BIN,
        CAFFEINATE_BIN, SCREENCAPTURE_BIN,
        SIPS_BIN,
      ]);
    });
    await named("returns the original window error after the whole ladder", async () => {
      const c = captureDeps({ shot: { exitCode: 1, stdout: "", stderr: "could not create image from display\n" } });
      expect(await captureWindow(501, "/tmp/w.png", c.deps)).toEqual({ success: false, error: "could not create image from display" });
      expect(c.cmds.map((cmd) => cmd[0])).toEqual([
        SCREENCAPTURE_BIN,
        CAFFEINATE_BIN, SCREENCAPTURE_BIN,
        CAFFEINATE_BIN, SCREENCAPTURE_BIN,
      ]);
      // Every caffeinate is bounded, so none outlives the call.
      for (const cmd of c.cmds.filter((x) => x[0] === CAFFEINATE_BIN)) expect(cmd).toContain("-t");
    });
  });

  it("a blank image is a failure, never attached; screencapture's own error comes back", async () => {
    expect(await captureWindow(501, "/tmp/w.png", captureDeps({ striped: false }).deps)).toEqual({
      success: false,
      error: "macOS returned a blank image for that window (it may be minimized, or its contents were not kept)",
    });
    expect(await captureWindow(9, "/tmp/w.png", captureDeps({ shot: { exitCode: 1, stdout: "", stderr: "could not create image from window\n" } }).deps)).toEqual({ success: false, error: "could not create image from window" });
  });

  it("isBlankGrid: a flat grid is blank, any real spread is not", () => {
    expect(isBlankGrid({ cols: 2, rows: 1, cells: Float32Array.from([40, 41]) })).toBe(true);
    expect(isBlankGrid({ cols: 2, rows: 1, cells: Float32Array.from([40, 90]) })).toBe(false);
  });
});

describe("spaceWindows (the windows of one chosen Space)", () => {
  const displays: DisplaySpaces[] = [
    { index: 1, name: "Color LCD", width: 1512, height: 982, origin: { x: 0, y: 0 }, spaces: [{ index: 1, uuid: "a", current: true, managedId: 4 }, { index: 2, uuid: "b", current: false, managedId: 570 }, { index: 3, uuid: "c", current: false }] },
  ];
  const list = (l: WindowList) => async () => ({ success: true as const, list: l });

  it("returns that Space's windows, front to back, sized for the menu", async () => {
    const r = await spaceWindows({ display: 1, space: 2 }, { displays: async () => displays, list: list({ windows: [win(1, [4]), win(2, [570], { app: "Safari", title: "Docs" })] as never, mappingError: null }) });
    expect(r).toEqual({ success: true, windows: [{ id: 2, app: "Safari", title: "Docs", width: 800, height: 600 }] });
  });

  it("every failure is plain English and never a guess", async () => {
    const cases: Array<[{ display: number; space: number }, Parameters<typeof spaceWindows>[1], string, string]> = [
      [{ display: 9, space: 1 }, { displays: async () => displays, list: list({ windows: [], mappingError: null }) }, "Screen 9 is not connected.", "invalid-args"],
      [{ display: 1, space: 7 }, { displays: async () => displays, list: list({ windows: [], mappingError: null }) }, "Screen 1 has no space 7.", "invalid-args"],
      [{ display: 1, space: 3 }, { displays: async () => displays, list: list({ windows: [], mappingError: null }) }, "Can't tell which windows are on space 3: macOS gave it no id to match against.", "unavailable"],
      [{ display: 1, space: 2 }, { displays: async () => displays, list: list({ windows: [win(1, null)] as never, mappingError: "SLSCopySpacesForWindows is not available on this macOS" }) }, "Can't tell which windows are on space 2: SLSCopySpacesForWindows is not available on this macOS.", "unavailable"],
      [{ display: 1, space: 2 }, { displays: async () => displays, list: async () => ({ success: false as const, error: SWIFTC_MISSING }) }, SWIFTC_MISSING, "unavailable"],
    ];
    for (const [target, deps, error, code] of cases) expect(await spaceWindows(target, deps)).toEqual({ success: false, error, code: code as "unavailable" });
  });
});
