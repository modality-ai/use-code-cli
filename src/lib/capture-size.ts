/**
 * REASON: use-cdp-cli's Puppeteer clip rounds the EDGES to whole CSS px, not the size, so a span is
 * round(start + size) - round(start), times dpr. Rounding the size is off by one CSS px at x 643.6875, width 445.625.
 * The tool never reports a file of another size, so the rule has no tolerance.
 */

interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CaptureSize {
  w: number;
  h: number;
}

const span = (start: number, size: number): number => Math.round(start + size) - Math.round(start);

/** INFO: The device-pixel size a capture of `rect` (document CSS px) must have at `dpr`. */
export function expectedCaptureSize(rect: CaptureRect, dpr: number): CaptureSize {
  return {
    w: Math.round(span(rect.x, rect.width) * dpr),
    h: Math.round(span(rect.y, rect.height) * dpr),
  };
}

/** REASON: `see` only accepts a capture whose pixel file size equals expectedCaptureSize exactly; any difference means a wrong capture. */
export function reconcileCapture(
  rect: CaptureRect,
  dpr: number,
  pixels: { width: number; height: number },
): { expected: CaptureSize; isMatch: boolean } {
  const expected = expectedCaptureSize(rect, dpr);
  return { expected, isMatch: expected.w === pixels.width && expected.h === pixels.height };
}
