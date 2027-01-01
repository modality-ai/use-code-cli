/**
 * macOS desktop capture: `screencapture` writes a PNG, `sips` shrinks it, and
 * a luma grid decides whether a new frame differs enough from the last one
 * sent. DOM-free and process-injectable, so tests never need a real screen.
 *
 * Neither tool streams: screencapture cannot write to /dev/stdout and sips
 * does not read "-", so every step goes through a real temp file.
 */
import { OSASCRIPT_BIN, SCREENCAPTURE_BIN, SIPS_BIN, SYSTEM_PROFILER_BIN } from "../config/macos-bins";
import { missingScreenPermission } from "./screen-permission";
import { wakeStep, WAKE_HINT, WAKE_STEPS } from "./wake";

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

/** The real process runner (Bun.spawn); tests inject their own. */
export const defaultRunner: ProcessRunner = async (cmd) => {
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

/** screencapture's own words when the display gave it nothing to capture. */
export function isDisplayAsleepError(text: string): boolean {
  return /could not create image from display/i.test(text);
}

/**
 * Runs `attempt`; while `asleep` says the display is why it failed, one retry
 * after each WAKE_STEPS step. No wake before the first attempt: an awaited
 * caffeinate blocks for its whole -t, and the desktop stream samples every
 * 500 ms, so an up-front wake would cost every capture its timeout.
 */
export async function withDisplayAwake<R>(run: ProcessRunner, attempt: () => Promise<R>, asleep: (result: R) => boolean): Promise<R> {
  let result = await attempt();
  for (const step of WAKE_STEPS) {
    if (!asleep(result)) break;
    // The retry is the check: only a capture that works says the display woke.
    await wakeStep(run, step);
    result = await attempt();
  }
  return result;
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

/**
 * One silent (-x) PNG of one `display` (screencapture -D, 1-based) or of
 * `region`, written to `path`. `region` is in GLOBAL desktop points: callers
 * holding a display-relative one go through `captureTarget` first.
 */
export async function captureDesktop(path: string, region?: Region, run: ProcessRunner = defaultRunner, display?: number, missingPermission = run === defaultRunner ? missingScreenPermission : async () => null): Promise<StepResult> {
  const cmd = [SCREENCAPTURE_BIN, "-x", "-t", "png"];
  if (display !== undefined) cmd.push("-D", String(display));
  if (region) cmd.push("-R", `${region.x},${region.y},${region.width},${region.height}`);
  cmd.push(path);
  const result = await withDisplayAwake(
    run,
    () => runStep(run, cmd, path, "screencapture"),
    (r) => !r.success && isDisplayAsleepError(r.error),
  );
  if (result.success) return result;
  // REASON: screencapture gives the same words for a missing permission and for a sleeping display.
  const notAllowed = await missingPermission();
  if (notAllowed) return { success: false, error: notAllowed };
  const hint = isDisplayAsleepError(result.error) ? ` ${WAKE_HINT}` : "";
  return { success: false, error: `${result.error}. ${SCREEN_RECORDING_HINT}${hint}` };
}

/** A positive whole number ("1", 2, …) from a query string or JSON body; anything else is null. */
export function parsePositiveInt(raw: unknown): number | null {
  const text = typeof raw === "number" ? String(raw) : raw;
  if (typeof text !== "string" || !/^\d+$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** A display number as screencapture -D takes it (1 = main). */
export const parseDisplay = parsePositiveInt;

/** A display's top-left corner in global desktop points. */
export interface Point {
  x: number;
  y: number;
}

/** One display as the capture menu lists it; `index` is screencapture's -D number. */
export interface DisplayInfo {
  index: number;
  name: string;
  /** Size in points. */
  width: number;
  height: number;
  /** Global origin (CGDisplayBounds), or null when it could not be read: then no region on this display. */
  origin: Point | null;
  /** CGDisplayCreateUUIDFromDisplayID, when read: how com.apple.spaces names this display. */
  uuid?: string;
}

/** The system_profiler fields listDisplays reads. */
interface ProfiledDisplay {
  _name?: string;
  _spdisplays_displayID?: string;
  _spdisplays_resolution?: string;
  spdisplays_main?: string;
}

/**
 * Displays from `system_profiler SPDisplaysDataType -json`, numbered the way
 * screencapture -D counts them: 1 is the main display, then the others in the
 * profiler's order. `origins` maps a CGDirectDisplayID to its global origin.
 * Unreadable JSON is [].
 */
export function parseDisplays(profileJson: string, origins: Map<number, DisplayBounds> | null): DisplayInfo[] {
  let parsed: { SPDisplaysDataType?: { spdisplays_ndrvs?: ProfiledDisplay[] }[] };
  try {
    parsed = JSON.parse(profileJson);
  } catch {
    return [];
  }
  const all = (parsed.SPDisplaysDataType ?? []).flatMap((gpu) => gpu.spdisplays_ndrvs ?? []);
  const sized = all.flatMap((d) => {
    const m = d._spdisplays_resolution ? /^\s*(\d+)\s*x\s*(\d+)/.exec(d._spdisplays_resolution) : null;
    return m ? [{ d, width: Number(m[1]), height: Number(m[2]) }] : [];
  });
  const isMain = (d: ProfiledDisplay) => d.spdisplays_main === "spdisplays_yes";
  const ordered = [...sized.filter((s) => isMain(s.d)), ...sized.filter((s) => !isMain(s.d))];
  return ordered.map(({ d, width, height }, i) => {
    const id = Number(d._spdisplays_displayID);
    const bounds = (Number.isSafeInteger(id) && origins?.get(id)) || null;
    return {
      index: i + 1,
      name: d._name?.trim() || `Display ${i + 1}`,
      width,
      height,
      origin: bounds ? { x: bounds.x, y: bounds.y } : null,
      ...(bounds?.uuid ? { uuid: bounds.uuid } : {}),
    };
  });
}

/**
 * JXA (read-only): every screen's CGDirectDisplayID, CGDisplayBounds origin
 * (global, top-left) and display UUID (the name com.apple.spaces uses).
 */
const DISPLAY_BOUNDS_JXA = [
  'ObjC.import("AppKit"); ObjC.import("CoreGraphics");',
  "var s = $.NSScreen.screens, out = [];",
  "for (var i = 0; i < s.count; i++) {",
  '  var id = ObjC.unwrap(s.objectAtIndex(i).deviceDescription.objectForKey("NSScreenNumber"));',
  "  var b = $.CGDisplayBounds(id), uuid = null;",
  "  try { uuid = ObjC.unwrap(ObjC.castRefToObject($.CFUUIDCreateString(null, $.CGDisplayCreateUUIDFromDisplayID(id)))); } catch (e) {}",
  "  out.push({ id: id, x: b.origin.x, y: b.origin.y, uuid: uuid });",
  "}",
  "JSON.stringify(out);",
].join("\n");

/** One display's global origin, plus its UUID when it was read. */
export interface DisplayBounds extends Point {
  uuid?: string;
}

/** Display id -> global origin (+ UUID), or null when osascript fails or prints something else. */
export function parseDisplayBounds(stdout: string): Map<number, DisplayBounds> | null {
  try {
    const rows: unknown = JSON.parse(stdout);
    if (!Array.isArray(rows)) return null;
    const map = new Map<number, DisplayBounds>();
    for (const r of rows as { id?: unknown; x?: unknown; y?: unknown; uuid?: unknown }[]) {
      if (typeof r.id === "number" && typeof r.x === "number" && typeof r.y === "number") {
        map.set(r.id, { x: r.x, y: r.y, ...(typeof r.uuid === "string" && r.uuid ? { uuid: r.uuid } : {}) });
      }
    }
    return map;
  } catch {
    return null;
  }
}

/** A read-only command's stdout, or null when it fails to start or exits non-zero. */
export async function readStdout(cmd: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore", env: process.env });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out : null;
  } catch {
    return null;
  }
}

/** A command's exit code, stdout and stderr - for callers that must report WHY it failed. */
export type CapturedRun = { exitCode: number; stdout: string; stderr: string };

export async function runCaptured(cmd: string[]): Promise<CapturedRun> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: process.env });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { exitCode, stdout, stderr };
  } catch (e) {
    return { exitCode: -1, stdout: "", stderr: e instanceof Error ? e.message : String(e) };
  }
}

/** `system_profiler SPDisplaysDataType -json` stdout, or null when it fails. */
export const readDisplayProfile = () => readStdout([SYSTEM_PROFILER_BIN, "SPDisplaysDataType", "-json"]);

/** `osascript -l JavaScript` stdout for DISPLAY_BOUNDS_JXA, or null when it fails. */
export const readDisplayBounds = () => readStdout([OSASCRIPT_BIN, "-l", "JavaScript", "-e", DISPLAY_BOUNDS_JXA]);

export interface ListDisplaysDeps {
  profile: () => Promise<string | null>;
  bounds: () => Promise<string | null>;
}

/** The displays for the capture menu; [] on any failure, never a throw. */
export async function listDisplays(deps: ListDisplaysDeps = { profile: readDisplayProfile, bounds: readDisplayBounds }): Promise<DisplayInfo[]> {
  try {
    const [profile, bounds] = await Promise.all([deps.profile().catch(() => null), deps.bounds().catch(() => null)]);
    if (!profile) return [];
    return parseDisplays(profile, bounds ? parseDisplayBounds(bounds) : null);
  } catch {
    return [];
  }
}

/** What screencapture is asked for: a global -R region or a -D display. */
export type CaptureTarget = { success: true; region?: Region; display?: number } | { success: false; error: string };

/** The display captured when none is named: screencapture -D 1 is the main display. */
export const MAIN_DISPLAY = 1;
/** Global desktop coordinates are anchored at the main display's top-left corner. */
export const MAIN_DISPLAY_ORIGIN: Point = { x: 0, y: 0 };

export const regionUnavailableOnDisplay = (display: number) =>
  `Region selection is unavailable on screen ${display}: its position on the desktop could not be read.`;

/**
 * A display-relative `region` on `display` becomes a GLOBAL -R rectangle
 * (screencapture's -R is desktop-wide), offset by the display's origin. With
 * a region, -D is left out: the global -R already names the screen, and -R
 * alone means the same thing on every macOS. The main display's origin is
 * always (0,0); another display's unknown origin is an error, never a silent (0,0).
 */
export function captureTarget(region: Region | undefined, display: number, origin: Point | null): CaptureTarget {
  if (!region) return { success: true, display };
  const at = display === MAIN_DISPLAY ? MAIN_DISPLAY_ORIGIN : origin;
  if (!at) return { success: false, error: regionUnavailableOnDisplay(display) };
  return { success: true, region: { ...region, x: region.x + at.x, y: region.y + at.y } };
}

/** The global origin of display `n` (1-based), or null when it is unknown. */
export async function displayOrigin(n: number, list: () => Promise<DisplayInfo[]> = listDisplays): Promise<Point | null> {
  return (await list()).find((d) => d.index === n)?.origin ?? null;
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
