/**
 * Pixel-level image evidence without a PNG decoder dependency: `sips`
 * (macOS) re-encodes any image it can read to an uncompressed BMP, and this
 * module parses that BMP into per-pixel RGB. On top of the raster: colour
 * matching with a tolerance, an exact bounding box, an ASCII art grid, a
 * dominant-colour palette, a luminance map, a lossless text encoding of every
 * pixel (encodeExact / decodeExact), and a self-calibration plus a positive
 * control so an all-zero read is never trusted silently.
 *
 * All of it is DOM-free and process-injectable, so tests feed generated BMPs
 * and never need a screen or a real image file.
 */

import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRunner, type ProcessRunner } from "./desktop-capture";
import { SIPS_BIN } from "../config/macos-bins";

/** An RGBA raster, row-major, top-down. Alpha is always 255 (see parseBmp). */
export interface Raster {
  width: number;
  height: number;
  /** 4 bytes per pixel: r, g, b, a. */
  data: Uint8Array;
}

export type RGB = readonly [number, number, number];

/** An inclusive rectangle in pixels: x0..x1 and y0..y1 both count. */
export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type DecodeResult = { ok: true; raster: Raster } | { ok: false; error: string };

/** Byte index of a channel inside a pixel, or -1 when the mask is not one whole byte. */
function maskByte(mask: number): number {
  for (let i = 0; i < 4; i++) if (mask >>> 0 === (0xff << (i * 8)) >>> 0) return i;
  return -1;
}

/**
 * An uncompressed 24/32-bit BMP (what sips writes) as RGBA. Anything else
 * (RLE, palettes, truncated data) is null. Alpha is dropped: BMP's fourth byte
 * is padding in BI_RGB and sips writes no alpha mask, so a stored 0 there is
 * not transparency and must not hide pixels from matching.
 */
export function parseBmp(bmp: Uint8Array): Raster | null {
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

  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rowStart = dataOffset + (topDown ? y : height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const px = rowStart + x * bytesPerPixel;
      const at = (y * width + x) * 4;
      data[at] = bmp[px + r]!;
      data[at + 1] = bmp[px + g]!;
      data[at + 2] = bmp[px + b]!;
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/**
 * A raster as a 32-bit BI_BITFIELDS top-down BMP — the layout sips writes.
 * Calibration and tests write through it so they exercise the real parser.
 */
export function encodeBmp(raster: Raster): Uint8Array {
  const { width, height, data } = raster;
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
      const src = (y * width + x) * 4;
      const at = dataOffset + y * stride + x * 4;
      b[at] = data[src + 2]!;
      b[at + 1] = data[src + 1]!;
      b[at + 2] = data[src]!;
      b[at + 3] = 255;
    }
  }
  return b;
}

/** A raster of `width` x `height`; `pixel` paints each point, black by default. */
export function createRaster(width: number, height: number, pixel?: (x: number, y: number) => RGB): Raster {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel ? pixel(x, y) : [0, 0, 0];
      const at = (y * width + x) * 4;
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/** Paint every pixel of `bounds` with `color`, clipped to the raster. */
export function fillBounds(raster: Raster, bounds: Bounds, color: RGB): void {
  const { width, height, data } = raster;
  const x1 = Math.min(bounds.x1, width - 1);
  const y1 = Math.min(bounds.y1, height - 1);
  for (let y = Math.max(0, bounds.y0); y <= y1; y++) {
    for (let x = Math.max(0, bounds.x0); x <= x1; x++) {
      const at = (y * width + x) * 4;
      data[at] = color[0];
      data[at + 1] = color[1];
      data[at + 2] = color[2];
      data[at + 3] = 255;
    }
  }
}

/** True when every channel of the pixel is within `tolerance` of `color`. */
export function matchesPixel(raster: Raster, x: number, y: number, color: RGB, tolerance: number): boolean {
  const at = (y * raster.width + x) * 4;
  const { data } = raster;
  return (
    Math.abs(data[at]! - color[0]) <= tolerance &&
    Math.abs(data[at + 1]! - color[1]) <= tolerance &&
    Math.abs(data[at + 2]! - color[2]) <= tolerance
  );
}

export interface MatchResult {
  /** Exact inclusive bounds of the matching pixels, or null when none matched. */
  bounds: Bounds | null;
  matched: number;
}

/** Every pixel within `tolerance` of `color`, with its exact bounding box. */
export function matchColor(raster: Raster, color: RGB, tolerance: number): MatchResult {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -1;
  let y1 = -1;
  let matched = 0;
  for (let y = 0; y < raster.height; y++) {
    for (let x = 0; x < raster.width; x++) {
      if (!matchesPixel(raster, x, y, color, tolerance)) continue;
      matched++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (matched === 0) return { bounds: null, matched };
  return { bounds: { x0, y0, x1, y1 }, matched };
}

/** `bounds` as the doc's `[x0,y0,x1,y1]`, or null. */
export function boundsArray(bounds: Bounds | null): [number, number, number, number] | null {
  return bounds ? [bounds.x0, bounds.y0, bounds.x1, bounds.y1] : null;
}

export function sameBounds(a: Bounds, b: Bounds): boolean {
  return a.x0 === b.x0 && a.y0 === b.y0 && a.x1 === b.x1 && a.y1 === b.y1;
}

/** True when `outer` fully contains `inner`. */
export function containsBounds(outer: Bounds, inner: Bounds): boolean {
  return outer.x0 <= inner.x0 && outer.y0 <= inner.y0 && outer.x1 >= inner.x1 && outer.y1 >= inner.y1;
}

/**
 * ASCII art of the matched colour over `bounds`, one character per cell:
 * `#` at least half the cell matched, `+` some but less than half, ` ` none.
 */
export function asciiArt(
  raster: Raster,
  color: RGB,
  tolerance: number,
  bounds: Bounds,
  cellWidth: number,
  cellHeight: number,
): string {
  const rows: string[] = [];
  for (let y = bounds.y0; y <= bounds.y1; y += cellHeight) {
    const yEnd = Math.min(y + cellHeight - 1, bounds.y1);
    let line = "";
    for (let x = bounds.x0; x <= bounds.x1; x += cellWidth) {
      const xEnd = Math.min(x + cellWidth - 1, bounds.x1);
      let hits = 0;
      let total = 0;
      for (let yy = y; yy <= yEnd; yy++) {
        for (let xx = x; xx <= xEnd; xx++) {
          total++;
          if (matchesPixel(raster, xx, yy, color, tolerance)) hits++;
        }
      }
      line += hits === 0 ? " " : hits * 2 >= total ? "#" : "+";
    }
    rows.push(line);
  }
  return rows.join("\n");
}

export interface PaletteEntry {
  rgb: [number, number, number];
  hex: string;
  count: number;
  /** Fraction of all pixels, 0..1. */
  share: number;
}

const hex = (color: RGB): string => `#${color.map((v) => v.toString(16).padStart(2, "0")).join("")}`;

/**
 * The most common colours, coarse-quantized to 16 levels per channel (so
 * gradients group into one entry) but reported as the bucket's mean colour.
 * Sorted by count, ties by bucket key, so the output is deterministic.
 */
export function dominantColors(raster: Raster, limit = 8): PaletteEntry[] {
  const counts = new Uint32Array(4096);
  const sums = new Float64Array(4096 * 3);
  const { data } = raster;
  const total = raster.width * raster.height;
  for (let i = 0; i < total; i++) {
    const at = i * 4;
    const r = data[at]!;
    const g = data[at + 1]!;
    const b = data[at + 2]!;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    counts[key]!++;
    sums[key * 3]! += r;
    sums[key * 3 + 1]! += g;
    sums[key * 3 + 2]! += b;
  }
  const entries: PaletteEntry[] = [];
  for (let key = 0; key < counts.length; key++) {
    const count = counts[key]!;
    if (count === 0) continue;
    const rgb: [number, number, number] = [
      Math.round(sums[key * 3]! / count),
      Math.round(sums[key * 3 + 1]! / count),
      Math.round(sums[key * 3 + 2]! / count),
    ];
    entries.push({ rgb, hex: hex(rgb), count, share: count / total });
  }
  entries.sort((a, b) => b.count - a.count || a.hex.localeCompare(b.hex));
  return entries.slice(0, limit);
}

/** 10-level luma ramp, dark to bright. */
export const LUMA_RAMP = " .:-=+*#%@";

/** Mean RGB over a pixel rectangle; an empty rectangle borrows its first row. */
function averageColor(raster: Raster, x0: number, x1: number, y0: number, y1: number): [number, number, number] {
  const top = Math.min(y0, raster.height - 1);
  const bottom = Math.min(Math.max(y1, top + 1), raster.height);
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = x0; x < x1; x++) {
      const at = (y * raster.width + x) * 4;
      r += raster.data[at]!;
      g += raster.data[at + 1]!;
      b += raster.data[at + 2]!;
      n++;
    }
  }
  return n === 0 ? [0, 0, 0] : [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

export interface ColorMap {
  cols: number;
  rows: number;
  /** ANSI truecolour lines: `▀` with the top half as foreground, the bottom as background. */
  art: string;
}

/**
 * A colour picture in the terminal: each character is a `▀` whose foreground
 * is the mean of the top half of its cell and whose background is the bottom
 * half, so one text row carries two rows of pixels. Columns default to 60 and
 * rows follow the image's aspect ratio (a character is about twice as tall as
 * it is wide).
 */
export function colorMap(raster: Raster, options: { cols?: number; rows?: number } = {}): ColorMap {
  const cols = Math.max(1, options.cols ?? 60);
  const rows = Math.max(1, options.rows ?? Math.round(((raster.height / raster.width) * cols) / 2));
  const lines: string[] = [];
  for (let row = 0; row < rows; row++) {
    const y0 = Math.floor((row * raster.height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((row + 1) * raster.height) / rows));
    const mid = y0 + Math.max(1, Math.floor((y1 - y0) / 2));
    let line = "";
    for (let col = 0; col < cols; col++) {
      const x0 = Math.floor((col * raster.width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((col + 1) * raster.width) / cols));
      const [tr, tg, tb] = averageColor(raster, x0, x1, y0, mid);
      const [br, bg, bb] = averageColor(raster, x0, x1, mid, y1);
      line += `\x1b[38;2;${tr};${tg};${tb}m\x1b[48;2;${br};${bg};${bb}m▀`;
    }
    lines.push(`${line}\x1b[0m`);
  }
  return { cols, rows, art: lines.join("\n") };
}

export interface LuminanceMap {
  cols: number;
  rows: number;
  /** Mean luma (0..255) per cell, row-major. */
  cells: Float32Array;
  /** The ramp-rendered grid, one line per row. */
  art: string;
}

/**
 * Mean luma per cell, rendered with {@link LUMA_RAMP}. Defaults suit a
 * terminal: at most 60 columns, rows adjusted for the ~2:1 character aspect.
 */
export function luminanceMap(raster: Raster, options: { cols?: number; rows?: number } = {}): LuminanceMap {
  // Never more cells than pixels: an empty cell would read as black.
  const cols = Math.min(raster.width, options.cols ?? Math.min(60, Math.max(1, Math.ceil(raster.width / 8))));
  const rows = Math.min(raster.height, options.rows ?? Math.min(40, Math.max(1, Math.round((raster.height / raster.width) * cols * 0.5))));
  const sums = new Float64Array(cols * rows);
  const counts = new Uint32Array(cols * rows);
  const { data } = raster;
  for (let y = 0; y < raster.height; y++) {
    const cellRow = Math.floor((y * rows) / raster.height) * cols;
    for (let x = 0; x < raster.width; x++) {
      const at = (y * raster.width + x) * 4;
      const cell = cellRow + Math.floor((x * cols) / raster.width);
      sums[cell]! += 0.299 * data[at]! + 0.587 * data[at + 1]! + 0.114 * data[at + 2]!;
      counts[cell]!++;
    }
  }
  const cells = new Float32Array(cols * rows);
  const lines: string[] = [];
  for (let row = 0; row < rows; row++) {
    let line = "";
    for (let col = 0; col < cols; col++) {
      const i = row * cols + col;
      const luma = counts[i] ? sums[i]! / counts[i]! : 0;
      cells[i] = luma;
      line += LUMA_RAMP[Math.round((luma / 255) * (LUMA_RAMP.length - 1))]!;
    }
    lines.push(line);
  }
  return { cols, rows, cells, art: lines.join("\n") };
}

/** First line of {@link encodeExact}'s text; the version guards the grammar below. */
const EXACT_MAGIC = "PIXT1";

const rgbKey = (data: Uint8Array, at: number): number => (data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!;

/**
 * The whole image as text, losslessly, so decoding it yields the identical
 * raster. Grammar (one item per line, surrounding whitespace ignored):
 *
 *   PIXT1 <width>x<height> colors=<n>
 *   P <index> #rrggbb          n lines: every exact colour, most frequent first
 *   <runs> | =                 height lines, top-down: `k` is one pixel of
 *                              colour index k, `k*n` is n of them; `=` repeats
 *                              the previous row
 *
 * Indices are base 36 so the most common colours take one character. The
 * averaged views (palette, luminance, picture) lose text and 1px edges; this
 * keeps every pixel, so an exact redraw is possible from the text alone.
 */
export function encodeExact(raster: Raster): string {
  const { width, height, data } = raster;
  const counts = new Map<number, number>();
  for (let at = 0; at < width * height * 4; at += 4) {
    const key = rgbKey(data, at);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const colors = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([key]) => key);
  const index = new Map(colors.map((key, i) => [key, i.toString(36)]));

  const lines = [`${EXACT_MAGIC} ${width}x${height} colors=${colors.length}`];
  colors.forEach((key, i) => lines.push(`P ${i.toString(36)} #${key.toString(16).padStart(6, "0")}`));
  let previous: string | null = null;
  for (let y = 0; y < height; y++) {
    const runs: string[] = [];
    let x = 0;
    while (x < width) {
      const key = rgbKey(data, (y * width + x) * 4);
      let n = 1;
      while (x + n < width && rgbKey(data, (y * width + x + n) * 4) === key) n++;
      runs.push(n === 1 ? index.get(key)! : `${index.get(key)}*${n}`);
      x += n;
    }
    const row = runs.join(" ");
    lines.push(row === previous ? "=" : row);
    previous = row;
  }
  return lines.join("\n");
}

/** The raster {@link encodeExact} wrote, or null with no partial result when the text is malformed. */
export function decodeExact(text: string): Raster | null {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const head = /^PIXT1 (\d+)x(\d+) colors=(\d+)$/.exec(lines[0] ?? "");
  if (!head) return null;
  const width = Number(head[1]);
  const height = Number(head[2]);
  const colorCount = Number(head[3]);
  if (lines.length !== 1 + colorCount + height) return null;

  const palette = new Map<string, number>();
  for (let i = 1; i <= colorCount; i++) {
    const entry = /^P ([0-9a-z]+) #([0-9a-f]{6})$/.exec(lines[i]!);
    if (!entry) return null;
    palette.set(entry[1]!, parseInt(entry[2]!, 16));
  }

  const data = new Uint8Array(width * height * 4);
  let previous: string | null = null;
  for (let y = 0; y < height; y++) {
    let row = lines[1 + colorCount + y]!;
    if (row === "=") {
      if (previous === null) return null;
      row = previous;
    }
    previous = row;
    let x = 0;
    for (const run of row.split(" ")) {
      const [k, rawCount] = run.split("*");
      const key = palette.get(k!);
      const n = rawCount === undefined ? 1 : Number(rawCount);
      if (key === undefined || !Number.isInteger(n) || n < 1 || x + n > width) return null;
      for (const end = x + n; x < end; x++) {
        const at = (y * width + x) * 4;
        data[at] = key >> 16;
        data[at + 1] = (key >> 8) & 0xff;
        data[at + 2] = key & 0xff;
        data[at + 3] = 255;
      }
    }
    if (x !== width) return null;
  }
  return { width, height, data };
}

/** Pixels whose RGB differs (alpha is always 255 here); null when the sizes differ. */
export function countDifferentPixels(a: Raster, b: Raster): number | null {
  if (a.width !== b.width || a.height !== b.height) return null;
  let different = 0;
  for (let at = 0; at < a.data.length; at += 4) {
    if (rgbKey(a.data, at) !== rgbKey(b.data, at)) different++;
  }
  return different;
}

/** `#rrggbb` or `r,g,b` (0-255 each); anything else is null. */
export function parseColor(raw: string): [number, number, number] | null {
  const text = raw.trim();
  const asHex = /^#?([0-9a-f]{6})$/i.exec(text);
  if (asHex) {
    const n = parseInt(asHex[1]!, 16);
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  }
  const parts = text.split(",").map((p) => p.trim());
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const [r, g, b] = parts.map(Number) as [number, number, number];
  return [r, g, b].every((v) => v >= 0 && v <= 255) ? [r, g, b] : null;
}

/** `<cellWidth>x<cellHeight>` in pixels; the default is the doc's 6x12. */
export interface Grid {
  cellWidth: number;
  cellHeight: number;
}

export const DEFAULT_GRID: Grid = { cellWidth: 6, cellHeight: 12 };

export function parseGrid(raw: string | undefined): Grid | null {
  if (raw === undefined) return DEFAULT_GRID;
  const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
  if (!m) return null;
  const cellWidth = Number(m[1]);
  const cellHeight = Number(m[2]);
  if (cellWidth === 0 || cellHeight === 0) return null;
  return { cellWidth, cellHeight };
}

export interface Calibration {
  ok: boolean;
  expected: Bounds;
  read: Bounds | null;
  detail: string;
}

/**
 * The doc's "calibrate first", automated: the command knows the answer
 * privately. Write a known target as a BMP, read it back through the real
 * parser and detector, and require an exact bbox match plus an empty read for
 * a colour that is not there (a detector that reports everything would pass
 * the first check alone).
 */
export function calibrate(parse: (bmp: Uint8Array) => Raster | null = parseBmp): Calibration {
  const width = 160;
  const height = 90;
  const expected: Bounds = { x0: 23, y0: 17, x1: 96, y1: 61 };
  const target: RGB = [255, 0, 255];
  const raster = createRaster(width, height, (x, y) =>
    x >= expected.x0 && x <= expected.x1 && y >= expected.y0 && y <= expected.y1 ? target : [0, 0, 0],
  );
  const back = parse(encodeBmp(raster));
  if (!back) {
    return { ok: false, expected, read: null, detail: "the BMP round trip failed: written data could not be parsed" };
  }
  const read = matchColor(back, target, 0).bounds;
  const absent = matchColor(back, [0, 255, 0], 0).bounds;
  if (read === null) {
    return { ok: false, expected, read, detail: "the known target was written but not detected" };
  }
  if (!sameBounds(read, expected)) {
    return { ok: false, expected, read, detail: `detected [${boundsArray(read)!.join(",")}] but the target is at [${boundsArray(expected)!.join(",")}]` };
  }
  if (absent !== null) {
    return { ok: false, expected, read, detail: "a colour that is not in the image was reported, so the detector over-matches" };
  }
  return { ok: true, expected, read, detail: "a known target was written, read back and located exactly; an absent colour read empty" };
}

export interface Control {
  ok: boolean;
  expected: Bounds;
  read: Bounds | null;
  detail: string;
}

/**
 * The doc's positive control: force a known overlap of the matched colour
 * into a copy of the raster and assert the detector reports at least that
 * rectangle. When the target read is empty, this is what distinguishes
 * "the feature is not there" from "the detector is broken".
 */
export function positiveControl(raster: Raster, color: RGB | null, tolerance: number): Control {
  const target: RGB = color ?? [255, 0, 255];
  const x0 = Math.min(Math.floor(raster.width / 4), raster.width - 1);
  const y0 = Math.min(Math.floor(raster.height / 4), raster.height - 1);
  const width = Math.max(1, Math.min(12, raster.width - x0));
  const height = Math.max(1, Math.min(9, raster.height - y0));
  const expected: Bounds = { x0, y0, x1: x0 + width - 1, y1: y0 + height - 1 };
  const forced: Raster = { width: raster.width, height: raster.height, data: new Uint8Array(raster.data) };
  fillBounds(forced, expected, target);
  const read = matchColor(forced, target, tolerance).bounds;
  if (read === null) {
    return { ok: false, expected, read, detail: "a forced overlap of the target colour was not detected" };
  }
  if (!containsBounds(read, expected)) {
    return { ok: false, expected, read, detail: `detected [${boundsArray(read)!.join(",")}] does not contain the forced [${boundsArray(expected)!.join(",")}]` };
  }
  return { ok: true, expected, read, detail: "a forced overlap of the target colour was detected" };
}

/**
 * Any image sips can read (PNG/JPEG/GIF/…/BMP) as a raster: sips re-encodes
 * it to an uncompressed BMP in a temp file, which is parsed and deleted.
 * macOS-only because of sips; injected in tests.
 */
export async function decodeImageFile(
  path: string,
  run: ProcessRunner = defaultRunner,
  platform: string = process.platform,
): Promise<DecodeResult> {
  if (platform !== "darwin") {
    return { ok: false, error: `Reading image pixels needs macOS sips; it is not available on ${platform}.` };
  }
  const bmpPath = join(tmpdir(), `pixels-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.bmp`);
  try {
    let result: { exitCode: number; stderr: string };
    try {
      result = await run([SIPS_BIN, "-s", "format", "bmp", path, "--out", bmpPath]);
    } catch (err) {
      return { ok: false, error: `sips could not start: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim();
      return { ok: false, error: `sips could not read "${path}"${stderr ? `: ${stderr}` : ` (exit ${result.exitCode})`}` };
    }
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(bmpPath);
    } catch (err) {
      return { ok: false, error: `sips wrote no BMP for "${path}": ${err instanceof Error ? err.message : String(err)}` };
    }
    const raster = parseBmp(bytes);
    if (!raster) return { ok: false, error: `sips produced a BMP this reader cannot parse for "${path}" (unsupported layout).` };
    return { ok: true, raster };
  } finally {
    try {
      rmSync(bmpPath, { force: true });
    } catch {
      // already gone
    }
  }
}
