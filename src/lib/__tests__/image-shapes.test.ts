import { describe, expect, it } from "bun:test";
import { findShapes, type Shape } from "../image-shapes";
import { createRaster, type Raster, type RGB } from "../pixels";
import { eachCase } from "./named-cases";

const WHITE: RGB = [255, 255, 255];
const TEAL: RGB = [45, 99, 96];
const GREY: RGB = [200, 198, 190];
const PAPER: RGB = [233, 231, 225];

type Radii = [number, number, number, number];

/** Inside a rounded rect [x0,x1)x[y0,y1) with per-corner radii tl/tr/br/bl. */
function inside(px: number, py: number, x0: number, y0: number, x1: number, y1: number, r: Radii): boolean {
  if (px < x0 || px > x1 || py < y0 || py > y1) return false;
  // The nearest corner's circle (tl, tr, br, bl = r[0..3]); built per call, no arrays.
  const left = px < (x0 + x1) / 2;
  const top = py < (y0 + y1) / 2;
  let cr: number;
  if (top) cr = left ? r[0] : r[1];
  else cr = left ? r[3] : r[2];
  const cx = left ? x0 + cr : x1 - cr;
  const cy = top ? y0 + cr : y1 - cr;
  const outX = left ? px < cx : px > cx;
  const outY = top ? py < cy : py > cy;
  return !(outX && outY) || Math.hypot(px - cx, py - cy) <= cr;
}

type Rect = [number, number, number, number];

/**
 * How the unit cell at (x, y) meets a convex rounded rect: every sample lies
 * strictly inside the cell, so a cell off the bounding box has none inside, and
 * a cell whose four corners are inside has all of them inside (convexity).
 */
function cellIn(x: number, y: number, [x0, y0, x1, y1]: Rect, r: Radii): "none" | "all" | "some" {
  if (x + 1 <= x0 || x >= x1 || y + 1 <= y0 || y >= y1) return "none";
  const all =
    inside(x, y, x0, y0, x1, y1, r) &&
    inside(x + 1, y, x0, y0, x1, y1, r) &&
    inside(x, y + 1, x0, y0, x1, y1, r) &&
    inside(x + 1, y + 1, x0, y0, x1, y1, r);
  return all ? "all" : "some";
}

/**
 * An anti-aliased (8x8 supersampled) rounded rect: a fill, or a ring of `stroke` px.
 * Only edge cells are supersampled; the rest are exactly 0 or 1 (see cellIn).
 */
function render(bg: RGB, fg: RGB, rect: Rect, r: Radii, stroke = 0, size: [number, number] = [120, 90]): Raster {
  const SS = 8;
  const [x0, y0, x1, y1] = rect;
  const innerRect: Rect = [x0 + stroke, y0 + stroke, x1 - stroke, y1 - stroke];
  const innerR = r.map((v) => Math.max(0, v - stroke)) as Radii;
  const coverage = (x: number, y: number): number => {
    const outer = cellIn(x, y, rect, r);
    const inner = stroke > 0 ? cellIn(x, y, innerRect, innerR) : "none";
    if (outer === "none" || inner === "all") return 0;
    if (outer === "all" && inner === "none") return 1;
    let cov = 0;
    for (let i = 0; i < SS; i++) {
      for (let j = 0; j < SS; j++) {
        const sx = x + (i + 0.5) / SS;
        const sy = y + (j + 0.5) / SS;
        const inOuter = inside(sx, sy, x0, y0, x1, y1, r);
        const inInner = stroke > 0 && inside(sx, sy, innerRect[0], innerRect[1], innerRect[2], innerRect[3], innerR);
        if (inOuter && !inInner) cov++;
      }
    }
    return cov / (SS * SS);
  };
  return createRaster(size[0], size[1], (x, y) => {
    const a = coverage(x, y);
    return [0, 1, 2].map((k) => Math.round(bg[k]! + (fg[k]! - bg[k]!) * a)) as unknown as RGB;
  });
}

const box = (s: Shape) => [s.box.x0, s.box.y0, s.box.x1, s.box.y1];
const of = (shapes: Shape[], kind: Shape["kind"], color: string) => shapes.filter((s) => s.kind === kind && s.color === color);

describe("findShapes: corner radius", () => {
  const cases: [string, RGB, RGB, number][] = [
    ["dark fill", WHITE, TEAL, 0],
    ["low-contrast fill", WHITE, PAPER, 0],
    ["dark 1px outline", WHITE, TEAL, 1],
    ["dark 2px outline", WHITE, TEAL, 2],
    ["grey 1px outline", WHITE, GREY, 1],
  ];
  it("exact box and stroke, radius within 1px, for r = 0..20, on every fill and outline", () => {
    eachCase(Object.fromEntries(cases.map((c) => [c[0], c])), ([, bg, fg, stroke]) => {
      const hexFg = `#${fg.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
      for (const r of [0, 3, 4, 6, 8, 12, 16, 20]) {
        const shapes = findShapes(render(bg, fg, [10, 10, 110, 80], [r, r, r, r], stroke));
        const found = of(shapes, stroke ? "outline" : "fill", hexFg);
        expect(found).toHaveLength(1);
        expect(box(found[0]!)).toEqual([10, 10, 109, 79]);
        if (stroke) expect(found[0]!.stroke).toBe(stroke);
        for (const v of found[0]!.radius!) expect(Math.abs(v - r)).toBeLessThanOrEqual(1);
      }
    });
  });

  it("measures each corner on its own (a sheet rounded only at the top)", () => {
    const shapes = findShapes(render(PAPER, WHITE, [0, 10, 120, 90], [20, 20, 0, 0], 0, [120, 90]));
    const sheet = of(shapes, "fill", "#ffffff")[0]!;
    expect(sheet.radius![0]).toBeGreaterThanOrEqual(19);
    expect(sheet.radius![1]).toBeGreaterThanOrEqual(19);
    expect(sheet.radius![2]).toBe(0);
    expect(sheet.radius![3]).toBe(0);
  });
});

describe("findShapes: joining and merging", () => {
  it("joins a rounded border cut into four lines by its anti-aliased corners into one outline", () => {
    const shapes = findShapes(render(WHITE, TEAL, [10, 10, 110, 80], [16, 16, 16, 16], 2));
    expect(of(shapes, "line", "#2d6360")).toHaveLength(0);
    expect(of(shapes, "outline", "#2d6360")).toHaveLength(1);
  });

  it("a border with a flat inside is one box: fill colour, border colour and width, radius", () => {
    const ring = render(WHITE, GREY, [10, 10, 110, 80], [8, 8, 8, 8], 1);
    // paint the inside (every pure-white pixel within the 1px stroke) a flat paper colour
    const filled = createRaster(ring.width, ring.height, (x, y) => {
      const at = (y * ring.width + x) * 4;
      const p: RGB = [ring.data[at]!, ring.data[at + 1]!, ring.data[at + 2]!];
      const isWhite = p.every((v) => v === 255);
      return isWhite && x >= 11 && x <= 108 && y >= 11 && y <= 78 ? PAPER : p;
    });
    const shapes = findShapes(filled);
    const ringBox = shapes.find((s) => s.kind === "outline" && s.color === "#c8c6be")!;
    expect(ringBox.fill).toBe("#e9e7e1");
    expect(box(ringBox)).toEqual([10, 10, 109, 79]);
    expect(ringBox.stroke).toBe(1);
    for (const v of ringBox.radius!) expect(Math.abs(v - 8)).toBeLessThanOrEqual(1);
    expect(of(shapes, "fill", "#e9e7e1")).toHaveLength(0); // merged into the box, not listed twice
  });

  it("a straight 1px rule is a line with its orientation, even when short in pixels", () => {
    const raster = createRaster(100, 40, (x, y) => (y === 20 && x >= 10 && x < 30 ? GREY : WHITE));
    const line = of(findShapes(raster), "line", "#c8c6be")[0]!;
    expect(line.orientation).toBe("horizontal");
    expect(line.stroke).toBe(1);
    expect(box(line)).toEqual([10, 20, 29, 20]);
  });

  it("ignores specks smaller than the minimum and lists the largest box first", () => {
    const raster = createRaster(60, 60, (x, y) => (x === 30 && y === 30 ? TEAL : x >= 10 && x < 50 && y >= 5 && y < 25 ? PAPER : WHITE));
    const shapes = findShapes(raster);
    expect(shapes.some((s) => s.color === "#2d6360")).toBe(false);
    expect(shapes[0]!.color).toBe("#ffffff");
    expect(box(of(shapes, "fill", "#e9e7e1")[0]!)).toEqual([10, 5, 49, 24]);
  });
});
