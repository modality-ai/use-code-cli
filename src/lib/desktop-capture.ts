/**
 * macOS desktop capture: `screencapture` writes a PNG, `sips` shrinks it, and
 * a luma grid decides whether a new frame differs enough from the last one
 * sent. DOM-free and process-injectable, so tests never need a real screen.
 *
 * Neither tool streams: screencapture cannot write to /dev/stdout and sips
 * does not read "-", so every step goes through a real temp file.
 */

const SCREENCAPTURE_BIN = "/usr/sbin/screencapture";
const SIPS_BIN = "/usr/bin/sips";

/** Gate sample size: small enough to parse in ~1 ms, big enough to see a dialog appear. */
export const GATE_SAMPLE = { width: 256, height: 160 } as const;
/** 32x20 cells of 8x8 sample px each. */
const GRID_COLS = 32;
const GRID_ROWS = 20;

/**
 * Gate thresholds. A cell changed when its mean luma (0-255) moved by more
 * than `cellLumaDelta` (above JPEG/scaling noise); a frame is new when at
 * least `minChangedCells` cells changed, so one blinking caret (one cell) is
 * not a frame. With no frame for `heartbeatMs` the gate asks for a heartbeat.
 */
export const GATE_DEFAULTS = { cellLumaDelta: 8, minChangedCells: 2, heartbeatMs: 1000 } as const;

export const SCREEN_RECORDING_HINT =
  "Grant Screen Recording to this terminal app in System Settings > Privacy & Security > Screen Recording, then restart it.";

/** A screen rectangle in points (screencapture -R), not device pixels. */
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Runs one process to completion; injected in tests. */
export type ProcessRunner = (cmd: string[]) => Promise<{ exitCode: number; stderr: string }>;

export type StepResult = { success: true; path: string } | { success: false; error: string };

const defaultRunner: ProcessRunner = async (cmd) => {
  // env: the current environment, as the other spawners in this repo pass it.
  const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe", stdin: "ignore", env: process.env });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stderr };
};

/** Desktop capture needs macOS's screencapture; everything else reports it honestly. */
export function desktopCaptureSupported(platform: string = process.platform): boolean {
  return platform === "darwin";
}

/** "x,y,w,h" as non-negative integers with a non-zero size; anything else is null. */
export function parseRegion(raw: string): Region | null {
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const [x, y, width, height] = parts.map(Number) as [number, number, number, number];
  if (![x, y, width, height].every(Number.isSafeInteger) || width === 0 || height === 0) return null;
  return { x, y, width, height };
}

async function runStep(run: ProcessRunner, cmd: string[], path: string, what: string): Promise<StepResult> {
  try {
    const { exitCode, stderr } = await run(cmd);
    if (exitCode === 0) return { success: true, path };
    return { success: false, error: `${what} failed (exit ${exitCode})${stderr.trim() ? `: ${stderr.trim()}` : ""}` };
  } catch (err) {
    return { success: false, error: `${what} could not start: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** One silent (-x) PNG of the whole desktop, or of `region`, written to `path`. */
export async function captureDesktop(path: string, region?: Region, run: ProcessRunner = defaultRunner): Promise<StepResult> {
  const cmd = [SCREENCAPTURE_BIN, "-x", "-t", "png"];
  if (region) cmd.push("-R", `${region.x},${region.y},${region.width},${region.height}`);
  cmd.push(path);
  const result = await runStep(run, cmd, path, "screencapture");
  return result.success ? result : { success: false, error: `${result.error}. ${SCREEN_RECORDING_HINT}` };
}

/** How sips should re-encode: an exact size (-z, may squash) or a longest side (-Z). */
export type ShrinkOptions =
  | { format: "bmp"; size: { width: number; height: number } }
  | { format: "jpeg"; quality: number; maxSide?: number };

export function shrinkImage(src: string, dest: string, options: ShrinkOptions, run: ProcessRunner = defaultRunner): Promise<StepResult> {
  const cmd = [SIPS_BIN];
  if (options.format === "bmp") {
    cmd.push("-z", String(options.size.height), String(options.size.width), "-s", "format", "bmp");
  } else {
    if (options.maxSide !== undefined) cmd.push("-Z", String(options.maxSide));
    cmd.push("-s", "format", "jpeg", "-s", "formatOptions", String(options.quality));
  }
  cmd.push(src, "--out", dest);
  return runStep(run, cmd, dest, "sips");
}

/** Mean luma per cell, row-major. */
export interface LumaGrid {
  cols: number;
  rows: number;
  cells: Float32Array;
}

/** Byte index of a channel inside a pixel, or -1 when the mask is not one whole byte. */
function maskByte(mask: number): number {
  for (let i = 0; i < 4; i++) if (mask >>> 0 === (0xff << (i * 8)) >>> 0) return i;
  return -1;
}

/**
 * Mean luma (Rec. 601) per cell of an uncompressed 24/32-bit BMP, the format
 * sips writes. Anything else (RLE, palettes, truncated data) is null.
 */
export function lumaGrid(bmp: Uint8Array, cols = GRID_COLS, rows = GRID_ROWS): LumaGrid | null {
  if (bmp.length < 54 || bmp[0] !== 0x42 || bmp[1] !== 0x4d) return null;
  const view = new DataView(bmp.buffer, bmp.byteOffset, bmp.byteLength);
  const dataOffset = view.getUint32(10, true);
  const width = view.getInt32(18, true);
  const rawHeight = view.getInt32(22, true);
  const bpp = view.getUint16(28, true);
  const compression = view.getUint32(30, true);
  if (width <= 0 || rawHeight === 0 || (bpp !== 24 && bpp !== 32)) return null;

  // BI_RGB stores BGR(A); BI_BITFIELDS (sips' choice) names the order in masks.
  let [r, g, b] = [2, 1, 0];
  if (compression === 3) {
    if (bmp.length < 66) return null;
    [r, g, b] = [54, 58, 62].map((at) => maskByte(view.getUint32(at, true))) as [number, number, number];
    if (r < 0 || g < 0 || b < 0) return null;
  } else if (compression !== 0) {
    return null;
  }

  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  const bytesPerPixel = bpp / 8;
  const stride = Math.ceil((width * bpp) / 32) * 4;
  if (dataOffset + stride * height > bmp.length) return null;

  const sums = new Float64Array(cols * rows);
  const counts = new Uint32Array(cols * rows);
  for (let y = 0; y < height; y++) {
    const rowStart = dataOffset + (topDown ? y : height - 1 - y) * stride;
    const cellRow = Math.floor((y * rows) / height) * cols;
    for (let x = 0; x < width; x++) {
      const px = rowStart + x * bytesPerPixel;
      const cell = cellRow + Math.floor((x * cols) / width);
      sums[cell]! += 0.299 * bmp[px + r]! + 0.587 * bmp[px + g]! + 0.114 * bmp[px + b]!;
      counts[cell]!++;
    }
  }
  const cells = new Float32Array(cols * rows);
  for (let i = 0; i < cells.length; i++) cells[i] = counts[i] ? sums[i]! / counts[i]! : 0;
  return { cols, rows, cells };
}

/** Cells whose luma moved by more than `delta`; a shape change counts as every cell. */
export function changedCells(a: LumaGrid, b: LumaGrid, delta: number = GATE_DEFAULTS.cellLumaDelta): number {
  if (a.cols !== b.cols || a.rows !== b.rows) return Math.max(a.cells.length, b.cells.length);
  let changed = 0;
  for (let i = 0; i < a.cells.length; i++) if (Math.abs(a.cells[i]! - b.cells[i]!) > delta) changed++;
  return changed;
}

export type GateVerdict = "frame" | "heartbeat" | "skip";

export interface ChangeGateOptions {
  cellLumaDelta?: number;
  minChangedCells?: number;
  heartbeatMs?: number;
}

/**
 * The first sample is always a frame. Later samples are compared with the
 * last frame SENT, not the previous sample, so a slow drift (a fade, a
 * progress bar creeping) still adds up to a frame instead of never crossing
 * the threshold one tick at a time.
 */
export function createChangeGate(options: ChangeGateOptions = {}): (grid: LumaGrid, now: number) => GateVerdict {
  const delta = options.cellLumaDelta ?? GATE_DEFAULTS.cellLumaDelta;
  const minCells = options.minChangedCells ?? GATE_DEFAULTS.minChangedCells;
  const heartbeatMs = options.heartbeatMs ?? GATE_DEFAULTS.heartbeatMs;
  let sent: LumaGrid | null = null;
  let lastEmit = 0;
  return (grid, now) => {
    if (sent === null || changedCells(sent, grid, delta) >= minCells) {
      sent = grid;
      lastEmit = now;
      return "frame";
    }
    if (now - lastEmit >= heartbeatMs) {
      lastEmit = now;
      return "heartbeat";
    }
    return "skip";
  };
}
