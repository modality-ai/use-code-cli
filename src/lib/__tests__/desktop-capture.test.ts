import { describe, expect, it } from "bun:test";
import { CAFFEINATE_BIN, SCREENCAPTURE_BIN, SIPS_BIN } from "../../config/macos-bins";
import {
  captureDesktop,
  captureTarget,
  changedCells,
  createChangeGate,
  desktopCaptureSupported,
  displayOrigin,
  GATE_DEFAULTS,
  listDisplays,
  lumaGrid,
  parseDisplay,
  parseDisplayBounds,
  parseDisplays,
  parseRegion,
  shrinkImage,
  type LumaGrid,
  type ProcessRunner,
} from "../desktop-capture";
import { WAKE_STEPS } from "../wake";
import { named } from "./named-cases";

type Pixel = (x: number, y: number) => [number, number, number];

/** sips' layout: BITMAPV5, 32 bpp BI_BITFIELDS (BGRA masks), top-down (negative height). */
function bmp32(width: number, height: number, pixel: Pixel): Uint8Array {
  const dataOffset = 138;
  const stride = width * 4;
  const b = Buffer.alloc(dataOffset + stride * height);
  b.write("BM", 0, "ascii");
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(dataOffset, 10);
  b.writeUInt32LE(124, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(-height, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(32, 28);
  b.writeUInt32LE(3, 30);
  b.writeUInt32LE(0x00ff0000, 54);
  b.writeUInt32LE(0x0000ff00, 58);
  b.writeUInt32LE(0x000000ff, 62);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, bl] = pixel(x, y);
      const at = dataOffset + y * stride + x * 4;
      b[at] = bl;
      b[at + 1] = g;
      b[at + 2] = r;
      b[at + 3] = 255;
    }
  }
  return b;
}

/** Classic layout: 40-byte header, 24 bpp BI_RGB, bottom-up rows padded to 4 bytes. */
function bmp24(width: number, height: number, pixel: Pixel): Uint8Array {
  const dataOffset = 54;
  const stride = Math.ceil((width * 3) / 4) * 4;
  const b = Buffer.alloc(dataOffset + stride * height);
  b.write("BM", 0, "ascii");
  b.writeUInt32LE(dataOffset, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(height, 22);
  b.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, bl] = pixel(x, y);
      const at = dataOffset + (height - 1 - y) * stride + x * 3;
      b[at] = bl;
      b[at + 1] = g;
      b[at + 2] = r;
    }
  }
  return b;
}

const grey = (v: number): Pixel => () => [v, v, v];
const grid = (values: number[], cols = values.length, rows = 1): LumaGrid => ({ cols, rows, cells: Float32Array.from(values) });

describe("parseRegion", () => {
  it("parseRegion takes x,y,w,h in whole points with a real size, nothing else", async () => {
    await named("accepts x,y,w,h as whole points, spaces allowed", async () => {
      expect(parseRegion("0,0,800,600")).toEqual({ x: 0, y: 0, width: 800, height: 600 });
      expect(parseRegion(" 10, 20 ,30,40 ")).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    });
    await named("rejects the wrong count, negatives, fractions, junk and a zero size", async () => {
      for (const raw of ["", "1,2,3", "1,2,3,4,5", "-1,0,10,10", "0,0,10.5,10", "0,0,0x10,10", "a,b,c,d", "0,0,0,10", "0,0,10,0", "0,0,1e3,10"]) {
        expect(parseRegion(raw)).toBeNull();
      }
    });
  });
});

describe("display selection", () => {
  it("captureDesktop adds -D N only when a display is given", async () => {
    const calls: string[][] = [];
    const run: ProcessRunner = async (cmd) => {
      calls.push(cmd);
      return { exitCode: 0, stderr: "" };
    };
    await captureDesktop("/t/a.png", undefined, run, 2);
    await captureDesktop("/t/b.png", undefined, run);
    expect(calls.filter((c) => c[0] === SCREENCAPTURE_BIN)).toEqual([
      [SCREENCAPTURE_BIN, "-x", "-t", "png", "-D", "2", "/t/a.png"],
      [SCREENCAPTURE_BIN, "-x", "-t", "png", "/t/b.png"],
    ]);
  });

  it("parseDisplay takes positive whole numbers only", () => {
    expect([parseDisplay("1"), parseDisplay("12"), parseDisplay(3)]).toEqual([1, 12, 3]);
    for (const bad of ["0", "-1", "1.5", "", "a", "2x", 0, 1.5, null, undefined, "99999999999999999999"]) expect(parseDisplay(bad)).toBeNull();
  });

  const profile = (ndrvs: object[]) => JSON.stringify({ SPDisplaysDataType: [{ _name: "GPU", spdisplays_ndrvs: ndrvs }] });
  const builtIn = { _name: "Color LCD", _spdisplays_displayID: "1", _spdisplays_resolution: "1512 x 982 @ 120.00Hz", spdisplays_main: "spdisplays_yes" };
  const dell = { _name: "DELL U2723QE", _spdisplays_displayID: "3", _spdisplays_resolution: "2560 x 1440 @ 60.00Hz" };

  it("display profiles and bounds are parsed, and an unknown origin is null, never a guess", async () => {
    await named("parseDisplays numbers the main display 1 (screencapture -D order) and attaches origins by display id", async () => {
      const origins = new Map([[1, { x: 0, y: 0 }], [3, { x: 1512, y: -458 }]]);
      expect(parseDisplays(profile([dell, builtIn]), origins)).toEqual([
        { index: 1, name: "Color LCD", width: 1512, height: 982, origin: { x: 0, y: 0 } },
        { index: 2, name: "DELL U2723QE", width: 2560, height: 1440, origin: { x: 1512, y: -458 } },
      ]);
    });
    await named("parseDisplays: no bounds means origin null (never a guessed 0,0); junk is []", async () => {
      expect(parseDisplays(profile([builtIn]), null)[0]!.origin).toBeNull();
      expect(parseDisplays(profile([{ _name: "x" }]), null)).toEqual([]);
      expect(parseDisplays("not json", null)).toEqual([]);
      expect(parseDisplays("{}", null)).toEqual([]);
    });
    await named("parseDisplayBounds keeps well-formed rows and rejects non-JSON", async () => {
      expect(parseDisplayBounds('[{"id":1,"x":0,"y":0},{"id":"bad"}]')).toEqual(new Map([[1, { x: 0, y: 0 }]]));
      expect(parseDisplayBounds("execution error")).toBeNull();
      expect(parseDisplayBounds("{}")).toBeNull();
    });
  });

  it("listDisplays never throws: failures are []", async () => {
    expect(await listDisplays({ profile: async () => null, bounds: async () => "[]" })).toEqual([]);
    expect(await listDisplays({ profile: async () => { throw new Error("spawn"); }, bounds: async () => { throw new Error("spawn"); } })).toEqual([]);
    const listed = await listDisplays({ profile: async () => profile([builtIn]), bounds: async () => { throw new Error("no osascript"); } });
    expect(listed).toEqual([{ index: 1, name: "Color LCD", width: 1512, height: 982, origin: null }]);
  });

  it("displayOrigin finds display N or null", async () => {
    const list = async () => [{ index: 2, name: "D", width: 1, height: 1, origin: { x: 5, y: 6 } }];
    expect(await displayOrigin(2, list)).toEqual({ x: 5, y: 6 });
    expect(await displayOrigin(1, list)).toBeNull();
  });

  it("captureTarget: global -R = region + origin; -D only for a whole display; unknown origin is an error", () => {
    const r = { x: 10, y: 20, width: 300, height: 200 };
    // The main display's origin is always (0,0): no lookup, never an error.
    expect(captureTarget(undefined, 1, null)).toEqual({ success: true, display: 1 });
    expect(captureTarget(r, 1, null)).toEqual({ success: true, region: r });
    expect(captureTarget(undefined, 2, null)).toEqual({ success: true, display: 2 });
    expect(captureTarget(r, 2, { x: 1512, y: -458 })).toEqual({ success: true, region: { x: 1522, y: -438, width: 300, height: 200 } });
    expect(captureTarget(r, 2, null)).toEqual({ success: false, error: "Region selection is unavailable on screen 2: its position on the desktop could not be read." });
  });
});

describe("desktopCaptureSupported", () => {
  it("is macOS only", () => {
    expect(desktopCaptureSupported("darwin")).toBe(true);
    expect(desktopCaptureSupported("linux")).toBe(false);
    expect(desktopCaptureSupported("win32")).toBe(false);
  });
});

describe("captureDesktop / shrinkImage commands", () => {
  function recorder(result = { exitCode: 0, stderr: "" }) {
    const calls: string[][] = [];
    const run: ProcessRunner = async (cmd) => {
      calls.push(cmd);
      return result;
    };
    return { calls, run };
  }

  it("captures silently as PNG, with -R only for a region, and wakes nothing when it works", async () => {
    await named("captures silently as PNG, with -R only for a region", async () => {
      const { calls, run } = recorder();
      expect(await captureDesktop("/t/a.png", undefined, run)).toEqual({ success: true, path: "/t/a.png" });
      await captureDesktop("/t/b.png", { x: 1, y: 2, width: 3, height: 4 }, run);
      const shots = calls.filter((c) => c[0] === SCREENCAPTURE_BIN);
      expect(shots).toEqual([
        [SCREENCAPTURE_BIN, "-x", "-t", "png", "/t/a.png"],
        [SCREENCAPTURE_BIN, "-x", "-t", "png", "-R", "1,2,3,4", "/t/b.png"],
      ]);
    });
    await named("does not wake a display that captures: an awaited caffeinate blocks for its -t", async () => {
      const { calls, run } = recorder();
      await captureDesktop("/t/a.png", undefined, run);
      expect(calls).toEqual([[SCREENCAPTURE_BIN, "-x", "-t", "png", "/t/a.png"]]);
    });
  });

  it("an asleep display walks the wake ladder until a capture succeeds", async () => {
    await named("walks the wake ladder in order: -u, then -d -u, retrying the capture after each", async () => {
      const calls: string[][] = [];
      const run: ProcessRunner = async (cmd) => {
        calls.push(cmd);
        return cmd[0] === CAFFEINATE_BIN ? { exitCode: 0, stderr: "" } : { exitCode: 1, stderr: "could not create image from display\n" };
      };
      const r = await captureDesktop("/t/a.png", undefined, run);
      expect(r).toMatchObject({ success: false });
      const shot = [SCREENCAPTURE_BIN, "-x", "-t", "png", "/t/a.png"];
      expect(calls).toEqual([
        shot,
        [CAFFEINATE_BIN, ...WAKE_STEPS[0]!],
        shot,
        [CAFFEINATE_BIN, ...WAKE_STEPS[1]!],
        shot,
      ]);
    });
    await named("stops the ladder as soon as a retried capture succeeds", async () => {
      const calls: string[][] = [];
      let shots = 0;
      const run: ProcessRunner = async (cmd) => {
        calls.push(cmd);
        if (cmd[0] === CAFFEINATE_BIN) return { exitCode: 0, stderr: "" };
        shots++;
        return shots === 1 ? { exitCode: 1, stderr: "could not create image from display\n" } : { exitCode: 0, stderr: "" };
      };
      expect(await captureDesktop("/t/a.png", undefined, run)).toEqual({ success: true, path: "/t/a.png" });
      // The retry after the first wake succeeded, so the -d step never runs.
      expect(calls.map((c) => c[0])).toEqual([SCREENCAPTURE_BIN, CAFFEINATE_BIN, SCREENCAPTURE_BIN]);
    });
    await named("a failed wake does not stop the retry", async () => {
      const calls: string[][] = [];
      let shots = 0;
      const run: ProcessRunner = async (cmd) => {
        calls.push(cmd);
        if (cmd[0] === CAFFEINATE_BIN) return { exitCode: 1, stderr: "caffeinate: not allowed" };
        shots++;
        return shots === 1 ? { exitCode: 1, stderr: "could not create image from display\n" } : { exitCode: 0, stderr: "" };
      };
      expect(await captureDesktop("/t/a.png", undefined, run)).toEqual({ success: true, path: "/t/a.png" });
      expect(calls.map((c) => c[0])).toEqual([SCREENCAPTURE_BIN, CAFFEINATE_BIN, SCREENCAPTURE_BIN]);
    });
    await named("a wake that throws is ignored too, and the capture still reports its own error", async () => {
      const calls: string[][] = [];
      const run: ProcessRunner = async (cmd) => {
        calls.push(cmd);
        if (cmd[0] === CAFFEINATE_BIN) throw new Error("ENOENT");
        return { exitCode: 1, stderr: "could not create image from display\n" };
      };
      const r = await captureDesktop("/t/a.png", undefined, run);
      expect(r).toMatchObject({ success: false });
      if (!r.success) expect(r.error).toContain("could not create image from display");
      // The display error walks the ladder: wake + retry per step.
      expect(calls.map((c) => c[0])).toEqual([
        SCREENCAPTURE_BIN,
        CAFFEINATE_BIN, SCREENCAPTURE_BIN,
        CAFFEINATE_BIN, SCREENCAPTURE_BIN,
      ]);
    });
  });

  it("does not retry an error that is not the display being asleep", async () => {
    const calls: string[][] = [];
    const run: ProcessRunner = async (cmd) => {
      calls.push(cmd);
      return cmd[0] === CAFFEINATE_BIN ? { exitCode: 0, stderr: "" } : { exitCode: 1, stderr: "could not create image from window\n" };
    };
    await captureDesktop("/t/a.png", undefined, run);
    expect(calls.map((c) => c[0])).toEqual([SCREENCAPTURE_BIN]);
  });

  it("a failed capture names the exit code, stderr, what was tried and the fix", async () => {
    await named("returns the original screencapture error plus a hint naming what was tried", async () => {
      const run: ProcessRunner = async (cmd) => (cmd[0] === CAFFEINATE_BIN ? { exitCode: 0, stderr: "" } : { exitCode: 1, stderr: "could not create image from display\n" });
      const r = await captureDesktop("/t/a.png", undefined, run);
      expect(r).toMatchObject({ success: false });
      if (r.success) return;
      expect(r.error.startsWith("screencapture failed (exit 1): could not create image from display")).toBe(true);
      expect(r.error).toContain("caffeinate -u");
      expect(r.error).toContain("caffeinate -d");
      expect(r.error).toContain("closed lid");
    });
    await named("a failed capture names the exit code, stderr and the Screen Recording fix", async () => {
      const { run } = recorder({ exitCode: 1, stderr: "could not create image from display\n" });
      const r = await captureDesktop("/t/a.png", undefined, run);
      expect(r.success).toBe(false);
      if (r.success) return;
      expect(r.error).toContain("exit 1");
      expect(r.error).toContain("could not create image from display");
      expect(r.error).toContain("Screen Recording");
    });
  });

  it("a runner that throws is a failed step, not a throw", async () => {
    const r = await captureDesktop("/t/a.png", undefined, async () => { throw new Error("ENOENT"); });
    expect(r).toMatchObject({ success: false });
  });

  it("sips gets -z h w for the gate BMP and -Z / formatOptions for JPEG", async () => {
    const { calls, run } = recorder();
    await shrinkImage("/t/a.png", "/t/g.bmp", { format: "bmp", size: { width: 256, height: 160 } }, run);
    await shrinkImage("/t/a.png", "/t/f.jpeg", { format: "jpeg", quality: 70, maxSide: 1280 }, run);
    await shrinkImage("/t/a.png", "/t/q.jpeg", { format: "jpeg", quality: 80 }, run);
    expect(calls).toEqual([
      [SIPS_BIN, "-z", "160", "256", "-s", "format", "bmp", "/t/a.png", "--out", "/t/g.bmp"],
      [SIPS_BIN, "-Z", "1280", "-s", "format", "jpeg", "-s", "formatOptions", "70", "/t/a.png", "--out", "/t/f.jpeg"],
      [SIPS_BIN, "-s", "format", "jpeg", "-s", "formatOptions", "80", "/t/a.png", "--out", "/t/q.jpeg"],
    ]);
  });
});

describe("lumaGrid", () => {
  it("averages each cell's Rec. 601 luma in screen order", async () => {
    await named("averages each cell of sips' 32-bit top-down BMP", async () => {
      // Left half white, right half black; top row of cells vs bottom row identical.
      const g = lumaGrid(bmp32(16, 8, (x) => (x < 8 ? [255, 255, 255] : [0, 0, 0])), 4, 2)!;
      expect(g.cols).toBe(4);
      expect(Array.from(g.cells).map(Math.round)).toEqual([255, 255, 0, 0, 255, 255, 0, 0]);
    });
    await named("keeps rows in screen order for top-down and bottom-up files alike", async () => {
      const topWhite: Pixel = (_x, y) => (y < 4 ? [255, 255, 255] : [0, 0, 0]);
      for (const bmp of [bmp32(8, 8, topWhite), bmp24(7, 8, topWhite)]) {
        expect(Array.from(lumaGrid(bmp, 1, 2)!.cells).map(Math.round)).toEqual([255, 0]);
      }
    });
    await named("weights channels as Rec. 601 luma", async () => {
      const g = lumaGrid(bmp32(4, 4, () => [255, 0, 0]), 1, 1)!;
      expect(g.cells[0]).toBeCloseTo(0.299 * 255, 3);
    });
  });

  it("rejects non-BMP, truncated and palette data", () => {
    expect(lumaGrid(new Uint8Array(10))).toBeNull();
    expect(lumaGrid(Buffer.from("PNG not a bitmap at all, but long enough to read a header from it!"))).toBeNull();
    expect(lumaGrid(bmp32(16, 16, grey(0)).subarray(0, 200))).toBeNull();
    const palette = Buffer.from(bmp24(4, 4, grey(0)));
    palette.writeUInt16LE(8, 28);
    expect(lumaGrid(palette)).toBeNull();
  });
});

describe("change gate", () => {
  const { cellLumaDelta, minChangedCells, heartbeatMs } = GATE_DEFAULTS;

  it("counts cells over the delta; a shape change is every cell", () => {
    expect(changedCells(grid([0, 0, 0]), grid([cellLumaDelta, cellLumaDelta + 1, 200]))).toBe(2);
    expect(changedCells(grid([0, 0]), grid([0, 0, 0]))).toBe(3);
  });

  it("a frame is sent when enough cells differ from the last frame sent", async () => {
    await named("the first sample is a frame", async () => {
      expect(createChangeGate()(grid([0, 0, 0, 0]), 0)).toBe("frame");
    });
    await named("changed: enough cells moved -> frame", async () => {
      const gate = createChangeGate();
      gate(grid([0, 0, 0, 0]), 0);
      expect(gate(grid([100, 100, 0, 0]), 100)).toBe("frame");
    });
    await named("unchanged: noise and a single blinking cell are skipped", async () => {
      expect(minChangedCells).toBeGreaterThan(1);
      const gate = createChangeGate();
      gate(grid([0, 0, 0, 0]), 0);
      expect(gate(grid([cellLumaDelta, 3, 0, 0]), 100)).toBe("skip");
      expect(gate(grid([255, 0, 0, 0]), 200)).toBe("skip");
    });
    await named("compares with the last frame sent, so a slow drift still becomes a frame", async () => {
      const gate = createChangeGate({ heartbeatMs: 1e9 });
      gate(grid([0, 0]), 0);
      expect(gate(grid([5, 5]), 1)).toBe("skip");
      expect(gate(grid([10, 10]), 2)).toBe("frame");
    });
    await named("thresholds are configurable", async () => {
      const gate = createChangeGate({ minChangedCells: 1, cellLumaDelta: 0 });
      gate(grid([0, 0]), 0);
      expect(gate(grid([1, 0]), 1)).toBe("frame");
    });
  });

  it("heartbeat: no frame for heartbeatMs -> one heartbeat, then the clock restarts", () => {
    const gate = createChangeGate();
    const still = grid([0, 0, 0, 0]);
    gate(still, 0);
    expect(gate(still, heartbeatMs - 1)).toBe("skip");
    expect(gate(still, heartbeatMs)).toBe("heartbeat");
    expect(gate(still, heartbeatMs + 500)).toBe("skip");
    expect(gate(still, 2 * heartbeatMs)).toBe("heartbeat");
  });
});
