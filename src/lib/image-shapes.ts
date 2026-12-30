/**
 * Shapes in a raster, as geometry a non-visual reader can redraw: flat fills,
 * outlines and lines, each with its exact colour, pixel box, stroke width and
 * measured corner radius, arranged as a containment tree.
 *
 * The steps:
 * 1. Regions: flood fill with a small tolerance to the SEED colour (never to
 *    the neighbour, so a gradient cannot drift), which folds near-identical
 *    anti-aliasing noise into its flat area.
 * 2. Classify each region by its box: thin and full = line; hollow with thin
 *    sides = outline; mostly full = fill; anything else = area.
 * 3. Join: a rounded border's corners are anti-aliased into colours of their
 *    own, which cuts it into four separate lines. Two horizontal and two
 *    vertical lines of one colour and stroke that frame one rectangle are put
 *    back together as one outline.
 * 4. Corner radius: per corner, the outer contour is located with sub-pixel
 *    coverage (each pixel's colour projected between the shape colour and the
 *    colour outside the corner), and a circle is fitted to it. This works for
 *    fills and strokes alike and does not depend on the tolerance in step 1.
 *
 * Pure and DOM-free: input is a Raster, output is plain data.
 */
import type { Bounds, Raster } from "./pixels";

export type ShapeKind = "fill" | "outline" | "line" | "area";

export interface Shape {
  kind: ShapeKind;
  /** The region's most common exact colour, #rrggbb. */
  color: string;
  /** Inclusive pixel box. */
  box: Bounds;
  /** Pixels in the region (for joined outlines, of all its pieces). */
  pixels: number;
  /** Line or outline thickness in px. */
  stroke?: number;
  /** For lines. */
  orientation?: "horizontal" | "vertical";
  /** Corner radius in px per corner [top-left, top-right, bottom-right, bottom-left]; fills and outlines only. */
  radius?: [number, number, number, number];
  /** For areas: the share of the box the region covers, 0..1. */
  coverage?: number;
  /** For outlines: the colour filling the inside, when one flat region fills it exactly. */
  fill?: string;
}

/** Two #rrggbb colours within `tolerance` on every channel. */
function sameColor(a: string, b: string, tolerance: number): boolean {
  const x = rgbOf(parseInt(a.slice(1), 16));
  const y = rgbOf(parseInt(b.slice(1), 16));
  return x.every((v, i) => Math.abs(v - y[i]!) <= tolerance);
}

export interface ShapeOptions {
  /** Per-channel tolerance to the seed colour when growing a region (default 6). */
  tolerance?: number;
  /** Smallest region kept, in pixels (default 40). */
  minPixels?: number;
  /** Smallest box side kept for anything but a line, in px (default 4). */
  minSide?: number;
}

const DEFAULTS = { tolerance: 6, minPixels: 40, minSide: 4 };
/** A line is at most this thick; an outline's sides at most this wide. */
const MAX_STROKE = 4;
/** A line is at least this long, whatever its pixel count (a 1px side of a small box is few pixels). */
const MIN_LINE = 16;
/** A fill covers at least this share of its box (a rounded corner costs a little). */
const FILL_MIN = 0.85;

type RGB = [number, number, number];

const px = (r: Raster, x: number, y: number): RGB => {
  const at = (y * r.width + x) * 4;
  return [r.data[at]!, r.data[at + 1]!, r.data[at + 2]!];
};
const keyAt = (r: Raster, i: number) => (r.data[i * 4]! << 16) | (r.data[i * 4 + 1]! << 8) | r.data[i * 4 + 2]!;
const hex = (key: number) => `#${key.toString(16).padStart(6, "0")}`;
const rgbOf = (key: number): RGB => [key >> 16, (key >> 8) & 0xff, key & 0xff];
const width = (b: Bounds) => b.x1 - b.x0 + 1;
const height = (b: Bounds) => b.y1 - b.y0 + 1;

interface Region {
  id: number;
  key: number;
  box: Bounds;
  pixels: number;
}

/** Step 1: every pixel labelled with its region; regions grown within `tolerance` of their seed. */
function regions(raster: Raster, tolerance: number): { labels: Int32Array; list: Region[] } {
  const { width: w, height: h, data } = raster;
  const labels = new Int32Array(w * h).fill(-1);
  const queue = new Int32Array(w * h);
  const list: Region[] = [];
  for (let seed = 0; seed < w * h; seed++) {
    if (labels[seed] !== -1) continue;
    const id = list.length;
    const sr = data[seed * 4]!;
    const sg = data[seed * 4 + 1]!;
    const sb = data[seed * 4 + 2]!;
    const counts = new Map<number, number>();
    const box = { x0: w, y0: h, x1: 0, y1: 0 };
    let head = 0;
    let tail = 0;
    const grow = (q: number) => {
      if (labels[q] !== -1) return;
      const at = q * 4;
      if (Math.abs(data[at]! - sr) > tolerance || Math.abs(data[at + 1]! - sg) > tolerance || Math.abs(data[at + 2]! - sb) > tolerance) return;
      labels[q] = id;
      queue[tail++] = q;
    };
    labels[seed] = id;
    queue[tail++] = seed;
    while (head < tail) {
      const p = queue[head++]!;
      const x = p % w;
      const y = (p - x) / w;
      const k = keyAt(raster, p);
      counts.set(k, (counts.get(k) ?? 0) + 1);
      if (x < box.x0) box.x0 = x;
      if (x > box.x1) box.x1 = x;
      if (y < box.y0) box.y0 = y;
      if (y > box.y1) box.y1 = y;
      // No per-pixel neighbour array: a Retina screenshot has millions of pixels.
      if (x > 0) grow(p - 1);
      if (x < w - 1) grow(p + 1);
      if (y > 0) grow(p - w);
      if (y < h - 1) grow(p + w);
    }
    let key = 0;
    let best = -1;
    for (const [k, n] of counts) {
      if (n > best || (n === best && k < key)) {
        key = k;
        best = n;
      }
    }
    list.push({ id, key, box, pixels: tail });
  }
  return { labels, list };
}

/** Consecutive pixels of region `id` from (x, y) stepping by (dx, dy). */
function run(labels: Int32Array, w: number, id: number, x: number, y: number, dx: number, dy: number, max: number): number {
  let n = 0;
  while (n < max && labels[(y + dy * n) * w + x + dx * n] === id) n++;
  return n;
}

/**
 * How much of pixel (x, y) the shape colour covers, 0..1: its colour
 * projected onto the segment from `outside` to `inside`. Anti-aliasing blends
 * linearly, so this is the pixel's coverage.
 */
function coverage(raster: Raster, x: number, y: number, inside: RGB, outside: RGB): number {
  const p = px(raster, x, y);
  const d = [inside[0] - outside[0], inside[1] - outside[1], inside[2] - outside[2]];
  const len2 = d[0]! * d[0]! + d[1]! * d[1]! + d[2]! * d[2]!;
  const t = ((p[0] - outside[0]) * d[0]! + (p[1] - outside[1]) * d[1]! + (p[2] - outside[2]) * d[2]!) / len2;
  return Math.min(1, Math.max(0, t));
}

/** Colours this close cannot be told apart, so no contour can be measured between them. */
const MIN_CONTRAST2 = 12 * 12;

/**
 * Step 4: one corner's radius. The corner is walked as if it were the top-left
 * one (sx/sy flip the axes for the others). For each row from the box edge,
 * the contour sits where coverage first reaches half; its sub-pixel position
 * comes from that pixel's coverage. The same is done per column, and the
 * radius whose quarter circle best fits all those points wins.
 */
function cornerRadius(raster: Raster, box: Bounds, inside: RGB, corner: 0 | 1 | 2 | 3): number {
  const right = corner === 1 || corner === 2;
  const bottom = corner === 2 || corner === 3;
  const ox = right ? box.x1 : box.x0;
  const oy = bottom ? box.y1 : box.y0;
  const sx = right ? -1 : 1;
  const sy = bottom ? -1 : 1;
  const outside = px(raster, ox, oy);
  const contrast2 = (inside[0] - outside[0]) ** 2 + (inside[1] - outside[1]) ** 2 + (inside[2] - outside[2]) ** 2;
  if (contrast2 < MIN_CONTRAST2) return 0;
  const limit = Math.floor(Math.min(width(box), height(box)) / 2);
  const at = (i: number, j: number) => coverage(raster, ox + sx * i, oy + sy * j, inside, outside);

  // Contour depth along a scan line, from the box edge, as an area: the
  // uncovered share of every pixel up to where the shape is fully covered.
  // For a stroke, coverage rises and then falls again inside, so the walk
  // stops at the first peak once it is at least half covered.
  const depth = (along: (k: number) => number): number | null => {
    let sum = 0;
    for (let k = 0; k < limit; k++) {
      const a = along(k);
      sum += 1 - a;
      if (a < 0.5) continue;
      if (a >= 0.999 || k + 1 >= limit || along(k + 1) < a) return sum;
    }
    return null;
  };
  const points: { u: number; d: number }[] = [];
  for (let j = 0; j < limit; j++) {
    const row = depth((i) => at(i, j));
    const col = depth((i) => at(j, i));
    if (row !== null) points.push({ u: j, d: row });
    if (col !== null) points.push({ u: j, d: col });
    if (row !== null && col !== null && row < 0.05 && col < 0.05) break;
  }
  if (points.length === 0) return 0;

  // Mean depth of a quarter circle of radius r over the pixel row [u, u+1]:
  // a row averages the contour over its height, and the arc curves within it.
  const SUB = 8;
  const depthAt = (r: number, v: number) => (v >= r ? 0 : r - Math.sqrt(r * r - (r - v) * (r - v)));
  const model = (r: number, u: number) => {
    let sum = 0;
    for (let i = 0; i < SUB; i++) sum += depthAt(r, u + (i + 0.5) / SUB);
    return sum / SUB;
  };
  let best = 0;
  let bestErr = Infinity;
  for (let r = 0; r <= limit; r += 0.25) {
    let err = 0;
    for (const p of points) err += (model(r, p.u) - p.d) ** 2;
    if (err < bestErr - 1e-9) {
      bestErr = err;
      best = r;
    }
  }
  return Math.round(best);
}

function radii(raster: Raster, box: Bounds, key: number): [number, number, number, number] {
  const inside = rgbOf(key);
  return [0, 1, 2, 3].map((c) => cornerRadius(raster, box, inside, c as 0 | 1 | 2 | 3)) as [number, number, number, number];
}

/** The share of the box inside the region's outer contour: per row, its first to its last pixel. */
function solidity(labels: Int32Array, w: number, reg: Region): number {
  const { box } = reg;
  let inside = 0;
  for (let y = box.y0; y <= box.y1; y++) {
    let first = -1;
    let last = -1;
    for (let x = box.x0; x <= box.x1; x++) {
      if (labels[y * w + x] !== reg.id) continue;
      if (first < 0) first = x;
      last = x;
    }
    if (first >= 0) inside += last - first + 1;
  }
  return inside / (width(box) * height(box));
}

/** Step 2: what one region is, or null when it is too small to matter. */
function classify(raster: Raster, labels: Int32Array, reg: Region, opts: typeof DEFAULTS): Shape | null {
  const { box } = reg;
  const w = width(box);
  const h = height(box);
  const fill = reg.pixels / (w * h);
  const color = hex(reg.key);
  // A line by its average thickness (pixels per unit length), not by how full
  // its box is: one anti-aliased pixel stuck to its side widens the box but
  // barely moves the average.
  const length = Math.max(w, h);
  const thickness = reg.pixels / length;
  if (Math.min(w, h) <= MAX_STROKE + 1 && length >= MIN_LINE && thickness >= 0.75 && thickness <= MAX_STROKE) {
    return { kind: "line", color, box, pixels: reg.pixels, stroke: Math.max(1, Math.round(thickness)), orientation: w >= h ? "horizontal" : "vertical" };
  }
  if (reg.pixels < opts.minPixels || w < opts.minSide || h < opts.minSide) return null;
  const W = raster.width;
  const midX = (box.x0 + box.x1) >> 1;
  const midY = (box.y0 + box.y1) >> 1;
  const sides = [
    run(labels, W, reg.id, box.x0, midY, 1, 0, w),
    run(labels, W, reg.id, box.x1, midY, -1, 0, w),
    run(labels, W, reg.id, midX, box.y0, 0, 1, h),
    run(labels, W, reg.id, midX, box.y1, 0, -1, h),
  ];
  const hollow = labels[midY * W + midX] !== reg.id;
  if (hollow && sides.every((s) => s >= 1 && s <= MAX_STROKE)) {
    const stroke = [...sides].sort((a, b) => a - b)[1]!;
    return { kind: "outline", color, box, pixels: reg.pixels, stroke, radius: radii(raster, box, reg.key) };
  }
  // A fill by its outline, not its pixel count: a button's label or a panel's
  // contents punch holes in it, but each row still spans its full width.
  if (solidity(labels, W, reg) >= FILL_MIN) return { kind: "fill", color, box, pixels: reg.pixels, radius: radii(raster, box, reg.key) };
  return { kind: "area", color, box, pixels: reg.pixels, coverage: fill };
}

/**
 * How far the ends of opposite sides may disagree: anti-aliased arc pixels
 * stick to a side's ends unevenly. The frame itself is set by the outer edges.
 */
const SIDE_SLACK = 6;

/**
 * Whether `side` draws the same stroke as `ref` over `background`. A border
 * that falls on a half pixel is drawn as two pixels at about half strength
 * (#c8c6be 1px becomes #e4e3de 2px on white), so sides are compared by ink:
 * the side's colour as a coverage between background and `ref`'s colour,
 * times its width, must equal `ref`'s width.
 */
function sameInk(side: Shape, ref: Shape, background: RGB, tolerance: number): boolean {
  if (sameColor(side.color, ref.color, tolerance)) return side.stroke === ref.stroke;
  const f = rgbOf(parseInt(ref.color.slice(1), 16));
  const c = rgbOf(parseInt(side.color.slice(1), 16));
  const d = [f[0] - background[0], f[1] - background[1], f[2] - background[2]];
  const len2 = d[0]! ** 2 + d[1]! ** 2 + d[2]! ** 2;
  if (len2 < MIN_CONTRAST2) return false;
  const a = ((c[0] - background[0]) * d[0]! + (c[1] - background[1]) * d[1]! + (c[2] - background[2]) * d[2]!) / len2;
  // The colour must lie on the blend line, not merely be as bright.
  const off = Math.hypot(...[0, 1, 2].map((i) => c[i]! - (background[i]! + a * d[i]!)));
  return a > 0.2 && a <= 1 && off <= 2 * tolerance && Math.abs(side.stroke! * a - ref.stroke!) <= 0.6;
}

/** Within `slack` px. */
const near = (a: number, b: number, slack: number) => Math.abs(a - b) <= slack;

/**
 * Step 3: four lines of one colour and stroke that frame one rectangle become
 * one outline. The corner gap may be up to half the shorter side (a pill).
 */
function joinFrames(raster: Raster, shapes: Shape[], tolerance: number): Shape[] {
  const lines = shapes.filter((s) => s.kind === "line");
  const used = new Set<Shape>();
  const joined: Shape[] = [];
  const hs = lines.filter((s) => s.orientation === "horizontal").sort((a, b) => a.box.y0 - b.box.y0);
  const vs = lines.filter((s) => s.orientation === "vertical");
  for (const top of hs) {
    if (used.has(top)) continue;
    for (const bottom of hs) {
      if (bottom === top || used.has(bottom) || bottom.box.y0 <= top.box.y1 + 1) continue;
      if (!near(bottom.box.x0, top.box.x0, SIDE_SLACK) || !near(bottom.box.x1, top.box.x1, SIDE_SLACK)) continue;
      // Inside the frame, just below its top: what the border is drawn over.
      const background = px(raster, (top.box.x0 + top.box.x1) >> 1, Math.min(bottom.box.y0 - 1, top.box.y1 + 2));
      if (!sameInk(bottom, top, background, tolerance)) continue;
      const frameH = bottom.box.y1 - top.box.y0 + 1;
      const gapLimit = Math.ceil(frameH / 2) + 1;
      const isLeft = (v: Shape) => v.box.x0 < top.box.x0 && top.box.x0 - v.box.x0 <= gapLimit;
      const isRight = (v: Shape) => v.box.x1 > top.box.x1 && v.box.x1 - top.box.x1 <= gapLimit;
      const side = (pick: (v: Shape) => boolean) =>
        vs.find(
          (v) =>
            !used.has(v) &&
            sameInk(v, top, background, tolerance) &&
            pick(v) &&
            v.box.y0 > top.box.y0 &&
            v.box.y1 < bottom.box.y1 &&
            v.box.y0 - top.box.y0 <= gapLimit &&
            bottom.box.y1 - v.box.y1 <= gapLimit,
        );
      const left = side(isLeft);
      const right = side(isRight);
      if (!left || !right || !near(left.box.y0, right.box.y0, SIDE_SLACK) || !near(left.box.y1, right.box.y1, SIDE_SLACK)) continue;
      const box = { x0: left.box.x0, y0: top.box.y0, x1: right.box.x1, y1: bottom.box.y1 };
      const pieces = [top, bottom, left, right];
      pieces.forEach((p) => used.add(p));
      const key = parseInt(top.color.slice(1), 16);
      joined.push({ kind: "outline", color: top.color, box, pixels: pieces.reduce((n, p) => n + p.pixels, 0), stroke: top.stroke!, radius: radii(raster, box, key) });
      break;
    }
  }
  return [...shapes.filter((s) => !used.has(s)), ...joined];
}

/**
 * An outline and the flat region exactly inside it are one box, the way CSS
 * draws it (background + border + radius). The inner region's own corners sit
 * in the border's anti-aliasing, so the outline's radius is the one to keep.
 */
function mergeFills(shapes: Shape[]): Shape[] {
  const merged = new Set<Shape>();
  // Innermost first: of nested frames, the fill belongs to the one it touches.
  const outlines = shapes.filter((x) => x.kind === "outline").sort((x, y) => width(x.box) * height(x.box) - width(y.box) * height(y.box));
  for (const outline of outlines) {
    const s = outline.stroke!;
    const inner = shapes.find(
      (f) =>
        !merged.has(f) &&
        (f.kind === "fill" || f.kind === "area") &&
        near(f.box.x0, outline.box.x0 + s, 1) &&
        near(f.box.y0, outline.box.y0 + s, 1) &&
        near(f.box.x1, outline.box.x1 - s, 1) &&
        near(f.box.y1, outline.box.y1 - s, 1),
    );
    if (!inner) continue;
    outline.fill = inner.color;
    merged.add(inner);
  }
  return shapes.filter((x) => !merged.has(x));
}

/** Every shape worth naming, largest box first. */
export function findShapes(raster: Raster, options: ShapeOptions = {}): Shape[] {
  const opts = { ...DEFAULTS, ...options };
  const { labels, list } = regions(raster, opts.tolerance);
  const shapes: Shape[] = [];
  for (const reg of list) {
    const shape = classify(raster, labels, reg, opts);
    if (shape) shapes.push(shape);
  }
  return mergeFills(joinFrames(raster, shapes, opts.tolerance)).sort((a, b) => width(b.box) * height(b.box) - width(a.box) * height(a.box) || a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0);
}
