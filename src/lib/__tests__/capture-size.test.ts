import { describe, expect, it } from "bun:test";
import { expectedCaptureSize, reconcileCapture } from "../capture-size";

describe("capture size invariant", () => {
  it("rounds the clip's edges, as use-cdp-cli's Puppeteer clip does", () => {
    // REASON: The clip's edges snap to 644..1089 = 445 CSS px, so the expected width is 890 device px at dpr 2.
    const rect = { x: 643.6875, y: 10.75, width: 445.625, height: 20.5 };
    expect(expectedCaptureSize(rect, 2)).toEqual({ w: 890, h: 40 });
    expect(reconcileCapture(rect, 2, { width: 890, height: 40 }).isMatch).toBe(true);
  });

  it("agrees with rounding the size for a whole-pixel origin", () => {
    expect(expectedCaptureSize({ x: 0, y: 0, width: 923, height: 4465.5 }, 2)).toEqual({ w: 1846, h: 8932 });
    expect(expectedCaptureSize({ x: 12, y: 40, width: 320.4, height: 44 }, 1.5)).toEqual({ w: 480, h: 66 });
  });

  it("applies a fractional dpr after the CSS span", () => {
    expect(expectedCaptureSize({ x: 0.5, y: 0.25, width: 99.75, height: 33.4 }, 1.25)).toEqual({ w: 124, h: 43 });
  });

  it("keeps a genuinely wrong capture void: no tolerance", () => {
    const rect = { x: 643.6875, y: 10.75, width: 445.625, height: 20.5 };
    for (const pixels of [
      { width: 892, height: 40 }, // INFO: One CSS px wider than the rounded-edge span.
      { width: 889, height: 40 }, // INFO: One device px short of the expected width.
      { width: 890, height: 38 }, // INFO: The bottom is clipped by two device px.
      { width: 640, height: 88 }, // INFO: The size of a different element.
      { width: 0, height: 0 },
    ]) {
      expect(reconcileCapture(rect, 2, pixels)).toEqual({ expected: { w: 890, h: 40 }, isMatch: false });
    }
  });
});
