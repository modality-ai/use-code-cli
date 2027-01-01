/**
 * Desktop source for the selector picker (Phase B, read-only): the pure rules
 * behind the Desktop tab. Leaf module: no DOM, no React, no sibling .client
 * imports - only lib's import-free desktop-capture constants/types and the picker's own model.
 *
 * The SSE route sends named `frame` / `heartbeat` / `error` events, but
 * connectSseStream delivers only their data payloads, so an event is told
 * apart by its shape: a frame carries the JPEG (`mime` + `data`), a heartbeat
 * carries only `seq`, `ts` and the last frame's geometry.
 */
import { MAIN_DISPLAY, SCREEN_RECORDING_HINT, regionUnavailableOnDisplay, type DisplayInfo, type Region } from "../../../../lib/desktop-capture";
import { SCREEN_NOT_ALLOWED } from "../../../../lib/screen-permission";
import type { FrameGeometry } from "../../../../lib/desktop-geometry";
import type { DisplaySpaces, SpaceInfo, SpacePermissions } from "../../../../lib/desktop-spaces";
import type { ErrorView } from "./SelectorPickerModel";

export type DesktopStatus = "starting" | "live" | "stopped" | "error" | "unsupported";

export interface DesktopState {
  status: DesktopStatus;
  /** The last frame shown; a heartbeat or a stop never replaces it. */
  frame: { seq: number; dataUrl: string } | null;
  seq: number;
  geometry: FrameGeometry;
  /** True after a heartbeat: the picture did not change. */
  quiet: boolean;
  /** The stream dropped and connectSseStream is retrying. */
  reconnecting: boolean;
  /** The region changed: the frame shown is the old region's until a new one arrives. */
  stale: boolean;
  error: string | null;
}

export const initialDesktopState: DesktopState = {
  status: "starting",
  frame: null,
  seq: 0,
  geometry: { region: null, pixels: null },
  quiet: false,
  reconnecting: false,
  stale: false,
  error: null,
};

export type DesktopEvent =
  | { type: "start"; regionChanged?: boolean }
  | { type: "open" }
  | { type: "frame"; seq: number; mime: string; data: string; geometry: FrameGeometry }
  | { type: "heartbeat"; seq: number; geometry: FrameGeometry }
  | { type: "error"; message: string }
  | { type: "httpError"; status: number }
  | { type: "disconnect" }
  | { type: "stop" };

/** A valid points rectangle, or null; mirrors what parseRegion accepts on the server. */
function regionOf(value: unknown): Region | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const nums = [r.x, r.y, r.width, r.height];
  if (!nums.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) return null;
  const [x, y, width, height] = nums as [number, number, number, number];
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function pixelsOf(value: unknown): { w: number; h: number } | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Record<string, unknown>;
  return typeof p.w === "number" && typeof p.h === "number" && p.w > 0 && p.h > 0 ? { w: p.w, h: p.h } : null;
}

function geometryOf(p: Record<string, unknown>): FrameGeometry {
  return { region: regionOf(p.region), pixels: pixelsOf(p.pixels) };
}

/** One SSE data payload as an event; null when it is neither a frame nor a heartbeat. */
export function parseDesktopEvent(payload: unknown): DesktopEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.error === "string") return { type: "error", message: p.error };
  if (typeof p.seq !== "number") return null;
  const geometry = geometryOf(p);
  if (typeof p.data === "string") {
    return { type: "frame", seq: p.seq, mime: typeof p.mime === "string" ? p.mime : "image/jpeg", data: p.data, geometry };
  }
  return { type: "heartbeat", seq: p.seq, geometry };
}

/** connectSseStream's onHttpError ("HTTP 501 …") as a reducer event. */
export function desktopHttpError(error: Error): DesktopEvent {
  return { type: "httpError", status: Number(/HTTP (\d+)/.exec(error.message)?.[1] ?? 0) };
}

/**
 * The server ends the stream after an error event; a client must close its
 * side too, or connectSseStream reads the end as a drop and reconnects,
 * restarting capture every second.
 */
export const desktopEventEndsStream = (event: DesktopEvent) => event.type === "error";

export const toDataUrl = (mime: string, data: string) => `data:${mime};base64,${data}`;

export function desktopReducer(state: DesktopState, event: DesktopEvent): DesktopState {
  switch (event.type) {
    case "start":
      // A restart keeps the last frame visible until the first new one arrives.
      return { ...state, status: "starting", error: null, quiet: false, reconnecting: false, stale: state.stale || !!event.regionChanged };
    case "open":
      return state.reconnecting ? { ...state, reconnecting: false } : state;
    case "frame":
      return {
        ...state,
        status: "live",
        frame: { seq: event.seq, dataUrl: toDataUrl(event.mime, event.data) },
        seq: event.seq,
        geometry: event.geometry,
        quiet: false,
        reconnecting: false,
        stale: false,
        error: null,
      };
    case "heartbeat":
      // Only the small status text may change: the frame is left untouched.
      if (!state.frame) return state;
      return { ...state, seq: event.seq, geometry: event.geometry, quiet: true };
    case "error":
      return { ...state, status: "error", error: event.message, quiet: false, reconnecting: false };
    case "httpError":
      return event.status === 501
        ? { ...state, status: "unsupported", error: DESKTOP_UNSUPPORTED, quiet: false, reconnecting: false }
        : { ...state, status: "error", error: `The desktop stream answered HTTP ${event.status}.`, quiet: false, reconnecting: false };
    case "disconnect":
      // connectSseStream retries on its own; the state says so instead of lying.
      return state.status === "stopped" || state.status === "unsupported" || state.status === "error" ? state : { ...state, reconnecting: true };
    case "stop":
      return { ...state, status: "stopped", quiet: false, reconnecting: false };
  }
}

export const DESKTOP_PRIVACY =
  "Everything on screen will be captured, including every window and notification. macOS only; needs Screen Recording permission.";
export const DESKTOP_UNSUPPORTED = "Desktop capture is macOS only.";
/** The See Desktop panel's shorter privacy note (plan §4, §6). */
export const DESKTOP_PANEL_PRIVACY = "Desktop capture saves everything on screen to uploads. macOS only; needs Screen Recording.";
/** The See Desktop panel's subline under the 501 copy. */
export const DESKTOP_MACOS_ONLY = "macOS only";
/** A typed region the route would reject (same rule as its 400). */
export const DESKTOP_REGION_INVALID = "Region must be x,y,w,h in whole points with a non-zero size.";
/** Add to message when the capture fails: the command line went in, the picture did not. */
export const DESKTOP_ATTACH_FAILED = "Couldn't attach the desktop screenshot; the command was added.";
/** Edit on a capture too large for the canvas (E7): it is added unedited instead. */
export const DESKTOP_TOO_LARGE = "Too large to edit: the capture was added as it is.";
/** Add on a Space before any window was picked there: nothing failed, there is just no picture yet. */
export const DESKTOP_PICK_WINDOW = "No window picked on that space yet, so only the command was added. Pick a window to attach its picture.";
export const DESKTOP_UNSUPPORTED_HINT = "Switch to Pick on page or Element list to continue.";

/** The one-line status under the preview; a heartbeat only changes this text. */
export function desktopStatusText(s: DesktopState): string {
  const retry = s.reconnecting ? " · reconnecting…" : "";
  switch (s.status) {
    case "starting":
      return `Starting desktop capture…${retry}`;
    case "live":
      return `${s.quiet ? `live · seq ${s.seq} · no change` : `live · seq ${s.seq}`}${retry}`;
    case "stopped":
      return `Stopped · last frame seq ${s.seq}`;
    case "unsupported":
      return DESKTOP_UNSUPPORTED;
    case "error":
      return "Desktop capture failed.";
  }
}

/** The geometry readout, or "" while nothing is known. */
export function desktopGeometryText(g: FrameGeometry): string {
  if (!g.pixels) return "";
  const px = `${g.pixels.w}×${g.pixels.h} px`;
  return g.region ? `${g.region.width}×${g.region.height} pt → ${px}` : `${px} (region unknown)`;
}

/** The error box for a failed or unsupported stream; null while it is fine. */
export function desktopErrorView(s: DesktopState): ErrorView | null {
  if (s.status === "unsupported") return { state: "S8c", title: DESKTOP_UNSUPPORTED, detail: "", hint: DESKTOP_UNSUPPORTED_HINT };
  if (s.status !== "error") return null;
  const message = s.error ?? "The desktop stream ended.";
  if (message.startsWith(SCREEN_NOT_ALLOWED)) {
    return { state: "S8c", title: SCREEN_NOT_ALLOWED, detail: message.slice(SCREEN_NOT_ALLOWED.length).trim() };
  }
  return {
    state: "S8c",
    title: "Desktop capture failed.",
    detail: message,
    hint: message.includes("Screen Recording") ? undefined : SCREEN_RECORDING_HINT,
  };
}

/** A rectangle in displayed CSS px of the preview (the painted image, not its box). */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);

/**
 * Where an `object-contain` image of `natural` size actually paints inside an
 * element of `box` size: letterboxing is not part of the picture, so a drag
 * must be measured against this rectangle, never the element's.
 */
export function containedBox(box: { w: number; h: number }, natural: { w: number; h: number }): Box | null {
  if (!(box.w > 0) || !(box.h > 0) || !(natural.w > 0) || !(natural.h > 0)) return null;
  const fit = Math.min(box.w / natural.w, box.h / natural.h);
  const w = natural.w * fit;
  const h = natural.h * fit;
  return { x: (box.w - w) / 2, y: (box.h - h) / 2, w, h };
}

/** Two pointer positions (px inside the painted image) as one box, in any drag direction, clamped to the image. */
export function dragBox(a: { x: number; y: number }, b: { x: number; y: number }, displayed: { w: number; h: number }): Box {
  const x0 = clamp(Math.min(a.x, b.x), 0, displayed.w);
  const x1 = clamp(Math.max(a.x, b.x), 0, displayed.w);
  const y0 = clamp(Math.min(a.y, b.y), 0, displayed.h);
  const y1 = clamp(Math.max(a.y, b.y), 0, displayed.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * A drag rectangle (displayed CSS px of the preview) as screen points.
 *
 * The chain is dragPx × (pixels.w / displayed.w) × (region.width / pixels.w):
 * where each JPEG pixel sits, then where it is on screen. The middle factor
 * cancels out, but it stays written out because BOTH region and pixels must be
 * real before a drag means anything - a missing one returns null (no guessed
 * dpr). Both corners are clamped to the image first and rounded separately, so
 * a drag that starts outside the picture is shortened, never shifted, and the
 * result never leaves the captured region.
 */
export function regionFromDrag(drag: Box, displayed: { w: number; h: number }, geometry: FrameGeometry): Region | null {
  const { region, pixels } = geometry;
  if (!region || !pixels || !(displayed.w > 0) || !(displayed.h > 0)) return null;
  const sx = (pixels.w / displayed.w) * (region.width / pixels.w);
  const sy = (pixels.h / displayed.h) * (region.height / pixels.h);
  const corner = (px: number, size: number, s: number) => Math.round(clamp(px, 0, size) * s);
  const left = Math.min(corner(drag.x, displayed.w, sx), region.width - 1);
  const top = Math.min(corner(drag.y, displayed.h, sy), region.height - 1);
  const right = Math.max(corner(drag.x + drag.w, displayed.w, sx), left + 1);
  const bottom = Math.max(corner(drag.y + drag.h, displayed.h, sy), top + 1);
  return { x: region.x + left, y: region.y + top, width: right - left, height: bottom - top };
}

/** The inverse: a points region drawn over the current frame, in displayed px; null when it cannot be placed. */
export function boxFromRegion(r: Region, displayed: { w: number; h: number }, frame: Region | null): Box | null {
  if (!frame || !(displayed.w > 0) || !(displayed.h > 0)) return null;
  const sx = displayed.w / frame.width;
  const sy = displayed.h / frame.height;
  return { x: (r.x - frame.x) * sx, y: (r.y - frame.y) * sy, w: r.width * sx, h: r.height * sy };
}

/** Points one arrow key moves or resizes a keyboard selection by. */
export const REGION_STEP = 10;

/**
 * Keyboard region editing: an arrow moves the selection, Shift+arrow resizes
 * it from its bottom-right corner. It never leaves `bounds` (the captured
 * region) and never shrinks below one step.
 */
export function nudgeRegion(r: Region, bounds: Region, key: string, resize: boolean, step: number = REGION_STEP): Region {
  const dx = key === "ArrowRight" ? step : key === "ArrowLeft" ? -step : 0;
  const dy = key === "ArrowDown" ? step : key === "ArrowUp" ? -step : 0;
  if (resize) {
    const width = clamp(r.width + dx, Math.min(step, bounds.width), bounds.x + bounds.width - r.x);
    const height = clamp(r.height + dy, Math.min(step, bounds.height), bounds.y + bounds.height - r.y);
    return { ...r, width, height };
  }
  return {
    ...r,
    x: clamp(r.x + dx, bounds.x, bounds.x + bounds.width - r.width),
    y: clamp(r.y + dy, bounds.y, bounds.y + bounds.height - r.height),
  };
}

/** The 8 resize handles, clockwise from the top-left. */
export const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
export type Handle = (typeof HANDLES)[number];
export type Size = { width: number; height: number };

/** The handle's edges, in order: [left, right] and [top, bottom]. */
const handleEdges = (handle: Handle) => ({
  left: handle.includes("w"),
  right: handle.includes("e"),
  top: handle.includes("n"),
  bottom: handle.includes("s"),
});

/**
 * Shift a region by (dx, dy) region units, kept inside `bounds`: it stops at
 * each edge and its size never changes. Rounded to whole region units.
 */
export function moveRegion(r: Region, dx: number, dy: number, bounds: Region): Region {
  return {
    ...r,
    x: Math.round(clamp(r.x + dx, bounds.x, bounds.x + bounds.width - r.width)),
    y: Math.round(clamp(r.y + dy, bounds.y, bounds.y + bounds.height - r.height)),
  };
}

/**
 * Drag one handle by (dx, dy): only the edges that handle owns move, so the
 * opposite edges stay fixed. The box is rounded to whole region units, never
 * shrinks below `min`, never leaves `bounds`, and never flips - a corner
 * dragged past its opposite stops at the minimum instead of mirroring.
 */
export function resizeRegion(r: Region, handle: Handle, dx: number, dy: number, bounds: Region, min: Size): Region {
  const e = handleEdges(handle);
  const maxRight = bounds.x + bounds.width;
  const maxBottom = bounds.y + bounds.height;
  // Each edge from its own side, so the opposite edge is literally untouched.
  let x = r.x;
  let y = r.y;
  let width = r.width;
  let height = r.height;
  if (e.left) {
    const right = r.x + r.width;
    x = Math.round(clamp(r.x + dx, bounds.x, right - min.width));
    width = right - x;
  }
  if (e.right) {
    width = Math.round(clamp(r.width + dx, min.width, maxRight - r.x));
  }
  if (e.top) {
    const bottom = r.y + r.height;
    y = Math.round(clamp(r.y + dy, bounds.y, bottom - min.height));
    height = bottom - y;
  }
  if (e.bottom) {
    height = Math.round(clamp(r.height + dy, min.height, maxBottom - r.y));
  }
  return { x, y, width, height };
}

/** The starting keyboard selection: the middle half of the captured region. */
export function centeredRegion(bounds: Region): Region {
  const width = Math.max(1, Math.round(bounds.width / 2));
  const height = Math.max(1, Math.round(bounds.height / 2));
  return { x: bounds.x + Math.round((bounds.width - width) / 2), y: bounds.y + Math.round((bounds.height - height) / 2), width, height };
}

export const REGION_UNAVAILABLE = "Region unavailable: the capture scale could not be measured.";

/** The line while a selection is being made: the same x,y,w,h as the tag on the selection. */
export const regionDraftLabel = (r: Region) => `Region: ${regionArg(r)}`;

/** "Region: full screen" or "Region: x,y · w×h" (points). */
export function regionLabel(r: Region | null): string {
  return r ? `Region: ${r.x},${r.y} · ${r.width}×${r.height}` : "Region: full screen";
}

/** "x,y,w,h", the form both `--region` and the route's ?region= take. */
export const regionArg = (r: Region) => `${r.x},${r.y},${r.width},${r.height}`;

/** `use-code-cli see --desktop --display N [--region x,y,w,h]`: what reproduces a display capture from the CLI. */
export function desktopSeeCommand(region: Region | null, display: number): string {
  const parts = ["use-code-cli see --desktop", `--display ${display}`];
  if (region) parts.push(`--region ${regionArg(region)}`);
  return parts.join(" ");
}

/** "- Where: display N[, space S][, window: App]". */
const whereLine = (display: number, space: number | null, app?: string) =>
  `- Where: display ${display}${space !== null ? `, space ${space}` : ""}${app !== undefined ? `, window: ${app || "unnamed"}` : ""}`;

/**
 * The block Add to message appends for a display capture (plan §3.5):
 * labeled lines in the selector picker's style, no backticks and no leading
 * `!`. The Screenshot line only when the picture attached. The region in the
 * command is relative to the display, as --display takes it. The CLI never
 * switches Spaces, so a capture from another Space says so on its run line
 * and the Where line records the Space.
 *
 *   Desktop capture (from the desktop preview):
 *   - Screenshot: [image: <path>]
 *   - Re-capture: to take this picture again, run: use-code-cli see --desktop --display 1 --region x,y,w,h
 *   - Where: display 1
 */
export function desktopMessage(region: Region | null, display: number, space: number | null = null, imagePath: string | null = null): string {
  const run = desktopSeeCommand(region, display);
  const lines = ["Desktop capture (from the desktop preview):"];
  if (imagePath) lines.push(`- Screenshot: [image: ${imagePath}]`);
  if (space !== null) {
    lines.push(`- Re-capture: the CLI captures whichever space is showing and never switches spaces; to capture display ${display} as it is now, run: ${run}`);
  } else {
    lines.push(`- Re-capture: to take this picture${imagePath ? " again" : ""}, run: ${run}`);
  }
  lines.push(whereLine(display, space));
  return lines.join("\n");
}

/** The stream URL for a display and a region relative to it. */
export function desktopStreamUrl(region: Region | null, display: number): string {
  return "/my/api/see/desktop/stream?" + (region ? `region=${regionArg(region)}&` : "") + `display=${display}`;
}

/** The capture route's body: the same region/display the preview streams. */
export function desktopCaptureBody(region: Region | null, display: number): { region?: string; display: number } {
  return { ...(region ? { region: regionArg(region) } : {}), display };
}

/** "Capture screen" menu copy, plain English. */
export const displayGroupLabel = (d: DisplayInfo) => `Display ${d.index} (${d.name}, ${d.width}×${d.height})`;
export const displayOptionLabel = (d: DisplayInfo) => `Display ${d.index} · current screen`;

/** Why a region cannot be selected on the chosen display, or null when it can. */
export function displayRegionNote(displays: DisplayInfo[] | null, display: number): string | null {
  // The main display's origin is always (0,0), listed or not.
  if (display === MAIN_DISPLAY) return null;
  const chosen = displays?.find((d) => d.index === display);
  return chosen && chosen.origin ? null : regionUnavailableOnDisplay(display);
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function parseSpace(v: unknown): SpaceInfo[] {
  if (!v || typeof v !== "object") return [];
  const sp = v as Partial<SpaceInfo>;
  return isNum(sp.index) ? [{ index: sp.index, uuid: typeof sp.uuid === "string" ? sp.uuid : "", current: sp.current === true }] : [];
}

/**
 * The spaces route's reply, or null when it is not one (unsupported, server
 * error). Missing Spaces are [] (whole-screen only) and a missing permission is
 * null (treated as not granted).
 */
export interface SpaceSources {
  displays: DisplaySpaces[];
  permissions: SpacePermissions;
}

export function parseSpacesReply(reply: unknown): SpaceSources | null {
  if (!reply || typeof reply !== "object") return null;
  const { success, displays, permissions } = reply as { success?: unknown; displays?: unknown; permissions?: unknown };
  if (success !== true || !Array.isArray(displays)) return null;
  const list = displays.flatMap((d: Partial<DisplaySpaces>) => {
    if (!d || !isNum(d.index) || typeof d.name !== "string" || !isNum(d.width) || !isNum(d.height)) return [];
    const origin = d.origin && isNum(d.origin.x) && isNum(d.origin.y) ? { x: d.origin.x, y: d.origin.y } : null;
    const spaces = Array.isArray(d.spaces) ? d.spaces.flatMap(parseSpace) : [];
    return [{ index: d.index, name: d.name, width: d.width, height: d.height, origin, spaces }];
  });
  const p = (permissions ?? {}) as Partial<Record<keyof SpacePermissions, unknown>>;
  const flag = (v: unknown) => (typeof v === "boolean" ? v : null);
  return { displays: list, permissions: { screenRecording: flag(p.screenRecording) } };
}

// ---- the screen / Space menu --------------------------------------------

/** What a menu option captures: `space` null is the display as it is now. */
export interface CaptureChoice {
  display: number;
  space: number | null;
}

export interface CaptureOption {
  value: string;
  label: string;
  choice: CaptureChoice;
  /** Another Space: choosing it lists that Space's windows (nothing switches). */
  otherSpace: boolean;
  disabled: boolean;
}

export interface CaptureMenu {
  groups: { label: string; options: CaptureOption[] }[];
  /** Some option is another Space: the privacy note says how those are captured. */
  hasOtherSpaces: boolean;
}

/** Why another Space cannot be chosen; shown on the disabled option itself, never hidden. */
export const SPACE_PERMISSION_REASON = "Needs Screen Recording permission";
export const DESKTOP_SPACES_PRIVACY =
  "Choosing another Space lists its windows; the window you pick is captured without switching the screen.";

/**
 * Per display: one option per Space ("Display 1 space 1 · current" is the
 * current one), then "Display 1 whole screen". A display without readable
 * Spaces keeps the phase-1 option. Without Screen Recording every other Space
 * is a disabled option that names the reason. Every option names one display:
 * there is no merged all-displays capture.
 */
export function captureMenu(displays: DisplaySpaces[], permissions: SpacePermissions | null): CaptureMenu {
  const canCapture = permissions?.screenRecording === true;
  let hasOtherSpaces = false;
  const groups = displays.map((d) => {
    const whole: CaptureOption = { value: String(d.index), label: "", choice: { display: d.index, space: null }, otherSpace: false, disabled: false };
    if (!d.spaces.length) return { label: displayGroupLabel(d), options: [{ ...whole, label: displayOptionLabel(d) }] };
    const spaces = d.spaces.map((sp): CaptureOption => {
      const base = `Display ${d.index} space ${sp.index}`;
      // The current Space lists its windows too: same value, same view, no switch.
      if (sp.current) return { value: `${d.index}:${sp.index}`, label: `${base} · current`, choice: { display: d.index, space: sp.index }, otherSpace: true, disabled: false };
      hasOtherSpaces = true;
      return {
        value: `${d.index}:${sp.index}`,
        label: canCapture ? base : `${base} (${SPACE_PERMISSION_REASON})`,
        choice: { display: d.index, space: sp.index },
        otherSpace: true,
        disabled: !canCapture,
      };
    });
    return { label: displayGroupLabel(d), options: [...spaces, { ...whole, label: `Display ${d.index} whole screen` }] };
  });
  return { groups, hasOtherSpaces };
}

export function findCaptureOption(menu: CaptureMenu, value: string): CaptureOption | null {
  return menu.groups.flatMap((g) => g.options).find((o) => o.value === value) ?? null;
}

/**
 * A window captured from another Space, without switching: it replaces the
 * live picture in the preview box, and Add attaches it.
 */
export type SpaceShot =
  | { status: "capturing"; space: number; window: string }
  | { status: "captured"; space: number; display: number; path: string; url: string; window: string; app: string }
  | { status: "failed"; space: number; error: string; window: string };

/** The note under the menu for each stage of a window capture. */
export function spaceShotNote(shot: SpaceShot): string {
  switch (shot.status) {
    case "capturing":
      return `Capturing ${shot.window} from space ${shot.space}…`;
    case "captured":
      return `Captured ${shot.window} from space ${shot.space} without switching. Add to message attaches it.`;
    case "failed":
      return shot.error;
  }
}

/** The retry button's label after a failed window capture. */
export const spaceRecaptureLabel = (window: string) => `Capture ${window} again`;

// ---- one window from another Space, without switching (step 1) ----------

/** A window the Desktop tab can capture from another Space. */
export interface SpaceWindow {
  id: number;
  app: string;
  title: string;
  width: number;
  height: number;
}

/** "Safari — Docs" (or just the app, or the id when macOS names neither). */
export const windowLabel = (w: Pick<SpaceWindow, "id" | "app" | "title">) => (w.title ? `${w.app || "Window"} — ${w.title}` : w.app || `Window ${w.id}`);
export const spaceWindowsHeading = (space: number) => `Windows on space ${space} (captured without switching)`;
export const spaceWindowsLoading = (space: number) => `Looking for windows on space ${space}…`;
export const spaceWindowsEmpty = (space: number) => `No app windows on space ${space}.`;
/** Under the captured window in the preview box. */
export const windowPreviewCaption = (space: number, window: string) => `Space ${space} · ${window} (captured without switching)`;

/** The windows route's reply: the list, its own plain-English failure, or null for anything else. */
export function parseSpaceWindowsReply(reply: unknown): { success: true; windows: SpaceWindow[] } | { success: false; error: string } | null {
  if (!reply || typeof reply !== "object") return null;
  const r = reply as { success?: unknown; windows?: unknown; error?: unknown };
  if (r.success === false && typeof r.error === "string") return { success: false, error: r.error };
  if (r.success !== true || !Array.isArray(r.windows)) return null;
  return {
    success: true,
    windows: r.windows.flatMap((w: Partial<SpaceWindow>) =>
      w && isNum(w.id) && isNum(w.width) && isNum(w.height)
        ? [{ id: w.id, app: typeof w.app === "string" ? w.app : "", title: typeof w.title === "string" ? w.title : "", width: w.width, height: w.height }]
        : [],
    ),
  };
}

/**
 * The block Add to message appends for a window picked on another Space: the
 * CLI cannot re-capture one window or switch Spaces, so the Where line says
 * what it was and the Note gives the nearest command (the whole display, as it
 * is now) with the command last, so nothing trails it.
 */
export function desktopWindowMessage(display: number, space: number, app: string, imagePath: string | null = null): string {
  const lines = ["Window capture (from the desktop preview):"];
  if (imagePath) lines.push(`- Screenshot: [image: ${imagePath}]`);
  lines.push(whereLine(display, space, app));
  lines.push(`- Note: the CLI cannot re-capture a single window or switch spaces; for the whole display as it is now, run: ${desktopSeeCommand(null, display)}`);
  return lines.join("\n");
}
