/**
 * Window capture from ANY Space, without switching the screen (step 1 of the
 * "virtual Space preview"). A macOS Space that is not on screen cannot be
 * rendered as a whole, but its windows can be captured one at a time.
 *
 * - Listing: a tiny Swift helper ("see-windows list"), compiled on first use
 *   with swiftc and cached under ~/.use-code-cli/bin by source hash. Its
 *   window -> Space mapping lives in lib/space-map-swift.ts (private SkyLight,
 *   the single place to fix).
 * - Capturing: `screencapture -l <id>`. Measured on this Mac (2026-12-18):
 *   ScreenCaptureKit (SCScreenshotManager) fails with -3811 for windows on a
 *   Space that has not been shown recently, while `screencapture -l` returns
 *   their real contents. A capture that comes back blank is reported, never
 *   attached.
 *
 * Every process is an injected dependency, so tests never compile, list or
 * capture anything real.
 */
import { rmSync } from "node:fs";
import { missingScreenPermission } from "./screen-permission";
import { GATE_SAMPLE, isDisplayAsleepError, lumaGrid, runCaptured, shrinkImage, withDisplayAwake, type CapturedRun, type LumaGrid, type StepResult } from "./desktop-capture";
import { SCREENCAPTURE_BIN } from "../config/macos-bins";
import type { DisplaySpaces } from "./desktop-spaces";
import { SPACE_MAP_SWIFT } from "./space-map-swift";
import { defaultSwiftHelperDeps, ensureSwiftHelper, helperHash, type HelperBuild, type SwiftHelperDeps } from "./swift-helper";

/**
 * The helper's entry point. `see-windows list` prints the layer-0 app windows
 * across all Spaces as one JSON line; capturing is screencapture -l, not this
 * helper. (No Swift string interpolation here: this is a JS template.)
 */
export const SEE_WINDOWS_MAIN_SWIFT = `import Foundation
import CoreGraphics

func emit(_ object: [String: Any]) {
  let data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data("{\\"ok\\":false}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\\n".utf8))
}

let args = CommandLine.arguments
if args.count == 2 && args[1] == "list" {
  let map = SpaceMap()
  let info = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
  var windows: [[String: Any]] = []
  for w in info {
    guard (w[kCGWindowLayer as String] as? Int) == 0, let id = w[kCGWindowNumber as String] as? Int else { continue }
    let b = w[kCGWindowBounds as String] as? [String: Double] ?? [:]
    let width = b["Width"] ?? 0
    let height = b["Height"] ?? 0
    if width < 40 || height < 40 { continue }
    var row: [String: Any] = [
      "id": id,
      "app": w[kCGWindowOwnerName as String] as? String ?? "",
      "title": w[kCGWindowName as String] as? String ?? "",
      "frame": ["x": b["X"] ?? 0, "y": b["Y"] ?? 0, "width": width, "height": height],
      "onscreen": (w[kCGWindowIsOnscreen as String] as? Bool) ?? false,
    ]
    if let spaces = map.spaces(forWindow: id) { row["spaces"] = spaces }
    windows.append(row)
  }
  var result: [String: Any] = ["ok": true, "windows": windows]
  if let error = map.error { result["mappingError"] = error }
  emit(result)
} else {
  emit(["ok": false, "error": "usage: see-windows list"])
  exit(2)
}
`;

/** One app window as the helper lists it. `spaces` is null when the Space mapping is unavailable. */
export interface WindowInfo {
  id: number;
  app: string;
  title: string;
  frame: { x: number; y: number; width: number; height: number };
  onscreen: boolean;
  /** ManagedSpaceIDs the window is on; null when SkyLight could not say. */
  spaces: number[] | null;
}

export interface WindowList {
  windows: WindowInfo[];
  /** Why windows cannot be matched to Spaces (plain English), or null. */
  mappingError: string | null;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The helper's `list` JSON, or null when it is not that. Never throws. */
export function parseWindowList(stdout: string): WindowList | null {
  try {
    const r: unknown = JSON.parse(stdout);
    if (!isObj(r) || r.ok !== true || !Array.isArray(r.windows)) return null;
    const windows = r.windows.flatMap((w: unknown): WindowInfo[] => {
      if (!isObj(w) || !isNum(w.id) || !isObj(w.frame)) return [];
      const f = w.frame;
      if (![f.x, f.y, f.width, f.height].every(isNum)) return [];
      return [{
        id: w.id,
        app: typeof w.app === "string" ? w.app : "",
        title: typeof w.title === "string" ? w.title : "",
        frame: { x: f.x as number, y: f.y as number, width: f.width as number, height: f.height as number },
        onscreen: w.onscreen === true,
        spaces: Array.isArray(w.spaces) ? w.spaces.filter(isNum) : null,
      }];
    });
    return { windows, mappingError: typeof r.mappingError === "string" ? r.mappingError : null };
  } catch {
    return null;
  }
}

/**
 * The windows on one Space (by ManagedSpaceID), front to back as the window
 * server lists them. When the mapping is unavailable this says so instead of
 * showing every window as if it were on that Space.
 */
export function windowsOnSpace(list: WindowList, managedSpaceId: number): { success: true; windows: WindowInfo[] } | { success: false; error: string } {
  if (list.mappingError) return { success: false, error: list.mappingError };
  return { success: true, windows: list.windows.filter((w) => w.spaces?.includes(managedSpaceId)) };
}

export type WindowHelperDeps = SwiftHelperDeps;

export const defaultWindowHelperDeps: WindowHelperDeps = defaultSwiftHelperDeps;

/** Rebuilt whenever either Swift source changes. */
export const HELPER_HASH = helperHash([SEE_WINDOWS_MAIN_SWIFT, SPACE_MAP_SWIFT]);

export const SWIFTC_MISSING =
  "Window capture needs the Swift compiler. Install the Xcode Command Line Tools (xcode-select --install), then try again.";

export const WINDOW_HELPER = {
  name: "see-windows",
  sources: { "main.swift": SEE_WINDOWS_MAIN_SWIFT, "space-map.swift": SPACE_MAP_SWIFT },
  swiftcMissing: SWIFTC_MISSING,
  buildFailed: "The window capture helper did not build",
};

export function ensureWindowHelper(deps: WindowHelperDeps = defaultWindowHelperDeps): Promise<HelperBuild> {
  return ensureSwiftHelper(WINDOW_HELPER, deps);
}

/** Every layer-0 app window across all Spaces, with their Spaces when SkyLight can say. */
export async function listWindows(deps: WindowHelperDeps = defaultWindowHelperDeps): Promise<{ success: true; list: WindowList } | { success: false; error: string }> {
  const helper = await ensureWindowHelper(deps);
  if (!helper.ok) return { success: false, error: helper.error };
  const r = await deps.run([helper.path, "list"]);
  const list = r.exitCode === 0 ? parseWindowList(r.stdout) : null;
  if (!list) return { success: false, error: `The window list could not be read: ${r.stderr.trim() || `helper exit ${r.exitCode}`}` };
  return { success: true, list };
}

export interface WindowCaptureDeps {
  run: (cmd: string[]) => Promise<CapturedRun>;
  readFile: (path: string) => Promise<Uint8Array>;
}

export const defaultWindowCaptureDeps: WindowCaptureDeps = { run: runCaptured, readFile: (path) => Bun.file(path).bytes() };

/** A luma grid this flat is a blank surface (macOS kept no contents), not a window. */
export const BLANK_LUMA_SPREAD = 2;

export function isBlankGrid(grid: LumaGrid): boolean {
  let min = Infinity;
  let max = -Infinity;
  for (const v of grid.cells) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return max - min < BLANK_LUMA_SPREAD;
}

/**
 * One window into `path` (PNG), without switching the screen: screencapture
 * -l <id> (-x silent, -o no shadow). The result is checked through the same
 * luma grid the desktop stream uses; a blank image is a failure.
 */
export async function captureWindow(id: number, path: string, deps: WindowCaptureDeps = defaultWindowCaptureDeps): Promise<StepResult> {
  const cmd = [SCREENCAPTURE_BIN, "-x", "-o", "-l", String(id), path];
  const shot = await withDisplayAwake(
    deps.run,
    () => deps.run(cmd),
    (r) => r.exitCode !== 0 && isDisplayAsleepError(r.stderr),
  );
  if (shot.exitCode !== 0) {
    const notAllowed = deps === defaultWindowCaptureDeps ? await missingScreenPermission() : null;
    return { success: false, error: notAllowed ?? (shot.stderr.trim() || `screencapture exit ${shot.exitCode}`) };
  }
  const bmp = `${path}.gate.bmp`;
  const small = await shrinkImage(path, bmp, { format: "bmp", size: GATE_SAMPLE }, deps.run);
  if (!small.success) return { success: false, error: small.error };
  const grid = lumaGrid(await deps.readFile(bmp).catch(() => new Uint8Array()));
  try { rmSync(bmp, { force: true }); } catch { /* temp already gone */ }
  if (!grid) return { success: false, error: "the capture could not be read back" };
  if (isBlankGrid(grid)) return { success: false, error: "macOS returned a blank image for that window (it may be minimized, or its contents were not kept)" };
  return { success: true, path };
}

// ---- the windows on one chosen Space ------------------------------------

/** What the Desktop tab shows for a window: enough to choose it. */
export interface WindowChoice {
  id: number;
  app: string;
  title: string;
  width: number;
  height: number;
}

export interface SpaceWindowsDeps {
  /** Displays with their Spaces (fresh read, carrying each Space's ManagedSpaceID). */
  displays: () => Promise<DisplaySpaces[]>;
  list: () => Promise<{ success: true; list: WindowList } | { success: false; error: string }>;
}

export type SpaceWindowsResult = { success: true; windows: WindowChoice[] } | { success: false; error: string; code: "invalid-args" | "unavailable" };

/**
 * The app windows on space `space` of display `display`, front to back. Every
 * failure is plain English and says why, so the UI shows the reason instead
 * of a blank image.
 */
export async function spaceWindows(target: { display: number; space: number }, deps: SpaceWindowsDeps): Promise<SpaceWindowsResult> {
  const displays = await deps.displays().catch(() => []);
  const display = displays.find((d) => d.index === target.display);
  if (!display) return { success: false, error: `Screen ${target.display} is not connected.`, code: "invalid-args" };
  const space = display.spaces.find((s) => s.index === target.space);
  if (!space) return { success: false, error: `Screen ${target.display} has no space ${target.space}.`, code: "invalid-args" };
  if (space.managedId === undefined) {
    return { success: false, error: `Can't tell which windows are on space ${target.space}: macOS gave it no id to match against.`, code: "unavailable" };
  }
  const listed = await deps.list().catch((e) => ({ success: false as const, error: e instanceof Error ? e.message : String(e) }));
  if (!listed.success) return { success: false, error: listed.error, code: "unavailable" };
  const on = windowsOnSpace(listed.list, space.managedId);
  if (!on.success) return { success: false, error: `Can't tell which windows are on space ${target.space}: ${on.error}.`, code: "unavailable" };
  return {
    success: true,
    windows: on.windows.map((w) => ({ id: w.id, app: w.app, title: w.title, width: Math.round(w.frame.width), height: Math.round(w.frame.height) })),
  };
}
