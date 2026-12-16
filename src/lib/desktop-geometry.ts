/**
 * Desktop capture geometry: how the JPEG pixels a client receives map back to
 * screen points. The backing scale is measured, never assumed (Retina is 2x,
 * an external display may be 1x), and the capture step is injectable so tests
 * never need a real screen.
 */
import type { Region, StepResult } from "./desktop-capture";

/** The points rectangle the scale probe captures; its pixel width is the backing scale. */
export const PROBE_REGION: Region = { x: 0, y: 0, width: 100, height: 100 };

/** A measured pixel size, as lib/image-size reports it. */
export interface PixelSize {
  width: number;
  height: number;
}

/** The wire shape of a frame's geometry: region in points, pixels of the JPEG. */
export interface FrameGeometry {
  region: Region | null;
  pixels: { w: number; h: number } | null;
}

/**
 * Backing scale from the probe: its pixel width over its point width (2 on a
 * Retina display, 1 on a non-Retina one). Null when the probe is unusable.
 */
export function scaleFromProbe(probe: PixelSize, points = PROBE_REGION.width): number | null {
  if (!(probe.width > 0) || !(probe.height > 0) || !(points > 0)) return null;
  return probe.width / points;
}

/** The screen in points from a full capture's pixels and the real scale; null, never a guess. */
export function screenRegion(screen: PixelSize, scale: number): Region | null {
  if (!(scale > 0) || !(screen.width > 0) || !(screen.height > 0)) return null;
  return { x: 0, y: 0, width: Math.round(screen.width / scale), height: Math.round(screen.height / scale) };
}

export interface ProbeDeps {
  /** One capture of PROBE_REGION into `path` (screencapture in production). */
  capture: (path: string, region: Region) => Promise<StepResult>;
  /** Read a PNG's pixel size (lib/image-size in production). */
  readSize: (path: string) => PixelSize | undefined;
}

/** One probe capture per stream: the real backing scale, or null (never a guessed one). */
export async function measureScale(deps: ProbeDeps, probePath: string): Promise<number | null> {
  const shot = await deps.capture(probePath, PROBE_REGION);
  if (!shot.success) return null;
  const size = deps.readSize(probePath);
  return size ? scaleFromProbe(size) : null;
}
