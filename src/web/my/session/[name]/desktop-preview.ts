/**
 * Desktop source for the selector picker (Phase B, read-only): the pure rules
 * behind the Desktop tab. Leaf module: no DOM, no React, no sibling .client
 * imports - only types from lib and the picker's own model.
 *
 * The SSE route sends named `frame` / `heartbeat` / `error` events, but
 * connectSseStream delivers only their data payloads, so an event is told
 * apart by its shape: a frame carries the JPEG (`mime` + `data`), a heartbeat
 * carries only `seq`, `ts` and the last frame's geometry.
 */
import type { Region } from "../../../../lib/desktop-capture";
import type { FrameGeometry } from "../../../../lib/desktop-geometry";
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
  error: string | null;
}

export const initialDesktopState: DesktopState = {
  status: "starting",
  frame: null,
  seq: 0,
  geometry: { region: null, pixels: null },
  quiet: false,
  reconnecting: false,
  error: null,
};

export type DesktopEvent =
  | { type: "start" }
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

export const toDataUrl = (mime: string, data: string) => `data:${mime};base64,${data}`;

export function desktopReducer(state: DesktopState, event: DesktopEvent): DesktopState {
  switch (event.type) {
    case "start":
      // A restart keeps the last frame visible until the first new one arrives.
      return { ...state, status: "starting", error: null, quiet: false, reconnecting: false };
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
export const DESKTOP_UNSUPPORTED_HINT = "Switch to Pick on page or Element list to continue.";
export const DESKTOP_PERMISSION_HINT =
  "Grant Screen Recording to this terminal app in System Settings > Privacy & Security > Screen Recording, then restart it.";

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
  return {
    state: "S8c",
    title: "Desktop capture failed.",
    detail: message,
    hint: message.includes("Screen Recording") ? undefined : DESKTOP_PERMISSION_HINT,
  };
}

/**
 * A drag rectangle (displayed CSS px of the preview) as screen points.
 *
 * The chain is dragPx × (pixels.w / displayed.w) × (region.width / pixels.w):
 * where each JPEG pixel sits, then where it is on screen. The middle factor
 * cancels out, but it stays written out because BOTH region and pixels must be
 * real before a drag means anything - a missing one returns null, and Phase B
 * does not drag at all.
 */
export function regionFromDrag(
  drag: { x: number; y: number; w: number; h: number },
  displayed: { w: number; h: number },
  geometry: FrameGeometry,
): Region | null {
  const { region, pixels } = geometry;
  if (!region || !pixels || displayed.w <= 0 || displayed.h <= 0) return null;
  const toPointsX = (px: number) => (px * (pixels.w / displayed.w) * (region.width / pixels.w));
  const toPointsY = (px: number) => (px * (pixels.h / displayed.h) * (region.height / pixels.h));
  const x = Math.round(region.x + toPointsX(Math.min(Math.max(drag.x, 0), displayed.w)));
  const y = Math.round(region.y + toPointsY(Math.min(Math.max(drag.y, 0), displayed.h)));
  const w = Math.max(1, Math.round(toPointsX(Math.max(0, Math.min(drag.w, displayed.w - drag.x)))));
  const h = Math.max(1, Math.round(toPointsY(Math.max(0, Math.min(drag.h, displayed.h - drag.y)))));
  // Never past the captured region, even after rounding.
  return {
    x: Math.min(x, region.x + region.width - 1),
    y: Math.min(y, region.y + region.height - 1),
    width: Math.min(w, region.x + region.width - x),
    height: Math.min(h, region.y + region.height - y),
  };
}

/** "x,y,w,h", the form both `--region` and the route's ?region= take. */
export const regionArg = (r: Region) => `${r.x},${r.y},${r.width},${r.height}`;
