/**
 * Shapes and OCR text as one containment tree, the way a non-visual reader
 * can rebuild a screen: each item sits under the smallest shape whose box
 * holds it, siblings in reading order (top to bottom, then left to right).
 */
import type { Shape } from "./image-shapes";
import type { TextLine } from "./image-text";
import type { Bounds, Raster } from "./pixels";

export interface LayoutText extends TextLine {
  /** The text's colour, or null when it could not be told from its background. */
  ink: string | null;
}

export type LayoutItem = { type: "shape"; shape: Shape } | { type: "text"; text: LayoutText };

export interface LayoutNode {
  item: LayoutItem;
  children: LayoutNode[];
}

export interface Layout {
  roots: LayoutNode[];
  /** Shapes left out to keep the tree short (the smallest ones). */
  omitted: number;
}

/** Glyph strokes found as shapes are part of a text line, not shapes of their own. */
const GLYPH_MARGIN = 3;
/** Squared RGB distance within which a shape has the text's own ink colour. */
const INK_MATCH2 = 64 * 64;

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const inkLike = (color: string, ink: string | null) => ink !== null && rgb(color).reduce((sum, v, i) => sum + (v - rgb(ink)[i]!) ** 2, 0) <= INK_MATCH2;

/** Narrower than this, a solid shape in the text's colour is a letter's stroke. */
const GLYPH_STROKE = 6;

/**
 * A shape inside a text line's box is a piece of a glyph when it is sparse
 * (letters leave most of their box empty), a stroke, or a narrow solid in the
 * text's ink. A wider solid stays, even in the ink colour: a badge behind the
 * text, or a checkbox the OCR line runs into.
 */
const isGlyph = (s: Shape, t: LayoutText) =>
  contains(t.box, s.box, GLYPH_MARGIN) &&
  (s.kind === "area" || s.kind === "line" || (inkLike(s.color, t.ink) && Math.min(s.box.x1 - s.box.x0, s.box.y1 - s.box.y0) + 1 < GLYPH_STROKE));

/**
 * How much a shape matters to the picture, for the cut to `maxShapes`: its
 * box area, except that a line counts by its length (a 1px divider has almost
 * no area but separates two parts of the screen).
 */
const weight = (s: Shape) => (s.kind === "line" ? Math.max(s.box.x1 - s.box.x0, s.box.y1 - s.box.y0) * LINE_WEIGHT : area(s.box));
const LINE_WEIGHT = 16;
/** Below this, a confidence is shown next to the text. */
export const LOW_CONFIDENCE = 0.8;

const area = (b: Bounds) => (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1);
const contains = (outer: Bounds, inner: Bounds, margin = 0) =>
  inner.x0 >= outer.x0 - margin && inner.y0 >= outer.y0 - margin && inner.x1 <= outer.x1 + margin && inner.y1 <= outer.y1 + margin;
const boxOf = (item: LayoutItem) => (item.type === "shape" ? item.shape.box : item.text.box);

/**
 * Reading order: siblings whose vertical centres fall inside one another's
 * height share a row (a tab bar whose labels start a pixel apart), rows go
 * top to bottom, and a row reads left to right.
 */
function inRows(list: LayoutNode[]): LayoutNode[] {
  const rows: LayoutNode[][] = [];
  for (const node of [...list].sort((a, b) => boxOf(a.item).y0 - boxOf(b.item).y0 || boxOf(a.item).x0 - boxOf(b.item).x0)) {
    const b = boxOf(node.item);
    const mid = (b.y0 + b.y1) / 2;
    const row = rows.find((r) => r.some((o) => {
      const ob = boxOf(o.item);
      return (mid >= ob.y0 && mid <= ob.y1) || ((ob.y0 + ob.y1) / 2 >= b.y0 && (ob.y0 + ob.y1) / 2 <= b.y1);
    }));
    if (row) row.push(node);
    else rows.push([node]);
  }
  return rows.flatMap((row) => row.sort((a, b) => boxOf(a.item).x0 - boxOf(b.item).x0));
}

export function buildLayout(shapes: Shape[], texts: LayoutText[], maxShapes: number): Layout {
  const real = shapes.filter((s) => !texts.some((t) => isGlyph(s, t)));
  const kept = [...real].sort((a, b) => weight(b) - weight(a)).slice(0, maxShapes);
  const items: LayoutItem[] = [...kept.map((shape) => ({ type: "shape" as const, shape })), ...texts.map((text) => ({ type: "text" as const, text }))];
  const nodes = items.map((item) => ({ item, children: [] as LayoutNode[] }));
  const roots: LayoutNode[] = [];
  for (const node of nodes) {
    const box = boxOf(node.item);
    let parent: LayoutNode | null = null;
    for (const candidate of nodes) {
      if (candidate === node || candidate.item.type !== "shape") continue;
      const cbox = candidate.item.shape.box;
      // A strictly larger box, or an equal box listed earlier (never both ways).
      const larger = area(cbox) > area(box) || (area(cbox) === area(box) && nodes.indexOf(candidate) < nodes.indexOf(node) && node.item.type === "text");
      if (!larger || !contains(cbox, box)) continue;
      if (!parent || area(cbox) < area((parent.item as { shape: Shape }).shape.box)) parent = candidate;
    }
    (parent ? parent.children : roots).push(node);
  }
  const order = (list: LayoutNode[]) => {
    const sorted = inRows(list);
    list.splice(0, list.length, ...sorted);
    list.forEach((n) => order(n.children));
  };
  order(roots);
  return { roots, omitted: real.length - kept.length };
}

const boxText = (b: Bounds) => `[${b.x0},${b.y0} → ${b.x1},${b.y1}] ${b.x1 - b.x0 + 1}x${b.y1 - b.y0 + 1}`;

function radiusText(r: Shape["radius"]): string {
  if (!r || r.every((v) => v === 0)) return "";
  return r.every((v) => v === r[0]) ? ` r=${r[0]}` : ` r=${r.join("/")}`;
}

/** One item as one line, e.g. `box #ffffff border #c8c6be 1px r=16 [16,557 → 106,600] 91x44`. */
export function describeItem(item: LayoutItem): string {
  if (item.type === "text") {
    const t = item.text;
    const ink = t.ink ? ` ${t.ink}` : "";
    const conf = t.confidence < LOW_CONFIDENCE ? ` (confidence ${t.confidence.toFixed(2)})` : "";
    return `text    ${JSON.stringify(t.text)}${ink} ${boxText(t.box)}${conf}`;
  }
  const s = item.shape;
  switch (s.kind) {
    case "outline":
      return s.fill
        ? `box     ${s.fill} border ${s.color} ${s.stroke}px${radiusText(s.radius)} ${boxText(s.box)}`
        : `outline ${s.color} ${s.stroke}px${radiusText(s.radius)} ${boxText(s.box)}`;
    case "fill":
      return `fill    ${s.color}${radiusText(s.radius)} ${boxText(s.box)}`;
    case "line":
      return `line    ${s.color} ${s.stroke}px ${s.orientation} ${boxText(s.box)}`;
    case "area":
      return `area    ${s.color} covering ${Math.round((s.coverage ?? 0) * 100)}% ${boxText(s.box)}`;
  }
}

/** The tree as indented lines, two spaces per level. */
export function renderLayout(layout: Layout): string[] {
  const lines: string[] = [];
  const walk = (list: LayoutNode[], depth: number) => {
    for (const node of list) {
      lines.push(`${"  ".repeat(depth)}${describeItem(node.item)}`);
      walk(node.children, depth + 1);
    }
  };
  walk(layout.roots, 0);
  return lines;
}

/** A character cell is about this much taller than it is wide in a terminal or a model's view. */
const CELL_ASPECT = 2.25;
/**
 * Shading by how far a cell is from the image's own background, as a share of
 * the image's spread: blank is the background, denser marks stand further
 * from it, in a light theme and a dark one alike. On a white page the bands
 * land where fixed brightness bands would (about 243/219/175/115).
 */
const SHADES: [number, string][] = [
  [0.06, " "],
  [0.18, "·"],
  [0.4, "░"],
  [0.7, "▒"],
  [Infinity, "▓"],
];
/** The spread is never taken below this, so a nearly flat image is not shaded as if it had strong contrast. */
const MIN_SPREAD = 40;

interface ShadeScale {
  background: number;
  spread: number;
}

/** Brightness levels per histogram bucket when finding the background. */
const BACKGROUND_BUCKET = 8;

/**
 * The background is the most common cell brightness (the fullest bucket of a
 * histogram, averaged inside it), not the median: a large panel of another
 * shade can hold the median while the page around it is still the background.
 * The spread is how far the 98th-percentile cell stands from it.
 */
function shadeScale(lumas: number[]): ShadeScale {
  const buckets = new Map<number, number[]>();
  for (const l of lumas) {
    const key = Math.floor(l / BACKGROUND_BUCKET);
    const list = buckets.get(key);
    if (list) list.push(l);
    else buckets.set(key, [l]);
  }
  let fullest: number[] = [255];
  for (const list of buckets.values()) if (list.length > fullest.length) fullest = list;
  const background = fullest.reduce((sum, l) => sum + l, 0) / fullest.length;
  const distances = lumas.map((l) => Math.abs(l - background)).sort((a, b) => a - b);
  const spread = Math.max(MIN_SPREAD, distances[Math.floor((distances.length - 1) * 0.98)] ?? 0);
  return { background, spread };
}

const shadeOf = (scale: ShadeScale, luma: number) => SHADES.find(([max]) => Math.abs(luma - scale.background) / scale.spread < max)![1];

/**
 * Columns a character takes in a terminal: 2 for East Asian wide and
 * full-width characters (CJK, kana, hangul, full-width forms) and emoji, else 1.
 */
export function charWidth(c: string): 1 | 2 {
  const cp = c.codePointAt(0)!;
  const wide =
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd);
  return wide ? 2 : 1;
}

/** Frames this close (px, every side) draw into the same cells, so only the outer one is drawn. */
const NESTED_FRAME_GAP = 3;

export interface PictureOptions {
  /** Columns of the picture; rows follow the image's aspect ratio. */
  cols: number;
}

export interface Picture {
  /** Plain characters: text in place, frames drawn, backgrounds shaded. What an agent reads. */
  plain: string;
  /**
   * The same picture in ANSI truecolour for a terminal: plain cells are `▀`
   * half blocks carrying the real colours of their top and bottom halves,
   * text and frames are real characters in their measured colours.
   */
  color: string;
}

type RGB = [number, number, number];

interface Cell {
  /** The plain character. */
  ch: string;
  /** True when `ch` is text or a frame, drawn in `fg` over `bg`; else a half block of `top` over `bottom`. */
  glyph: boolean;
  fg: RGB;
  bg: RGB;
  top: RGB;
  bottom: RGB;
}

const rgbOfHex = (hex: string): RGB => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
const lumaOf = (c: RGB) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];

/** Mean colour of a pixel rectangle [x0, x1) x [y0, y1), clipped; white when empty. */
function meanColor(raster: Raster, x0: number, x1: number, y0: number, y1: number): RGB {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = Math.max(0, y0); y < Math.min(y1, raster.height); y++) {
    for (let x = Math.max(0, x0); x < Math.min(x1, raster.width); x++) {
      const at = (y * raster.width + x) * 4;
      r += raster.data[at]!;
      g += raster.data[at + 1]!;
      b += raster.data[at + 2]!;
      n++;
    }
  }
  return n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : [255, 255, 255];
}

/**
 * The colour text is written on: the per-channel median of a 1px ring just
 * outside its box. Not the most common colour inside the box: on a textured
 * background (a frosted menu) every background pixel differs a little while
 * the letters share one exact colour, so "most common" would pick the ink.
 */
function textBackground(raster: Raster, box: Bounds): RGB {
  const ring: RGB[] = [];
  const at = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= raster.width || y >= raster.height) return;
    const i = (y * raster.width + x) * 4;
    ring.push([raster.data[i]!, raster.data[i + 1]!, raster.data[i + 2]!]);
  };
  for (let x = box.x0 - 1; x <= box.x1 + 1; x++) {
    at(x, box.y0 - 1);
    at(x, box.y1 + 1);
  }
  for (let y = box.y0; y <= box.y1; y++) {
    at(box.x0 - 1, y);
    at(box.x1 + 1, y);
  }
  if (ring.length === 0) return [255, 255, 255];
  const median = (k: 0 | 1 | 2) => ring.map((c) => c[k]).sort((a, b) => a - b)[ring.length >> 1]!;
  return [median(0), median(1), median(2)];
}

/**
 * The layout drawn as a picture: every cell starts as the real image (its
 * mean brightness as a shade, its top and bottom colours for the terminal),
 * measured boxes and lines are drawn with box-drawing characters (rounded
 * corners when the radius is 3px or more), and every OCR line is written
 * where it sits, over its own background, so no letter is smeared into shading.
 */
export function renderPicture(raster: Raster, layout: Layout, options: PictureOptions): Picture {
  const cols = Math.max(1, options.cols);
  const cw = raster.width / cols;
  const rows = Math.max(1, Math.round(raster.height / (cw * CELL_ASPECT)));
  const ch = raster.height / rows;
  const grid: Cell[][] = [];
  for (let row = 0; row < rows; row++) {
    const y0 = Math.floor(row * ch);
    const y1 = Math.max(y0 + 1, Math.floor((row + 1) * ch));
    const mid = y0 + Math.max(1, Math.floor((y1 - y0) / 2));
    const line: Cell[] = [];
    for (let col = 0; col < cols; col++) {
      const x0 = Math.floor(col * cw);
      const x1 = Math.max(x0 + 1, Math.floor((col + 1) * cw));
      const top = meanColor(raster, x0, x1, y0, mid);
      const bottom = meanColor(raster, x0, x1, mid, y1);
      const mean = meanColor(raster, x0, x1, y0, y1);
      line.push({ ch: "", glyph: false, fg: mean, bg: mean, top, bottom });
    }
    grid.push(line);
  }
  const scale = shadeScale(grid.flatMap((line) => line.map((c) => lumaOf(c.bg))));
  const shade = (luma: number) => shadeOf(scale, luma);
  for (const line of grid) for (const cell of line) cell.ch = shade(lumaOf(cell.bg));
  const colOf = (x: number) => Math.min(cols - 1, Math.max(0, Math.floor(x / cw)));
  const rowOf = (y: number) => Math.min(rows - 1, Math.max(0, Math.floor(y / ch)));
  const draw = (row: number, col: number, c: string, fg: RGB) => {
    const cell = grid[row]![col]!;
    cell.ch = c;
    cell.glyph = true;
    cell.fg = fg;
  };

  const shapes: Shape[] = [];
  const texts: LayoutText[] = [];
  const collect = (list: LayoutNode[]) => {
    for (const node of list) {
      if (node.item.type === "shape") shapes.push(node.item.shape);
      else texts.push(node.item.text);
      collect(node.children);
    }
  };
  collect(layout.roots);

  // Clear behind text first, to the colour it is written on, so its letters
  // are not smeared into shading and frames drawn next stay intact around it.
  const textBg = new Map<LayoutText, RGB>();
  for (const t of texts) {
    const bg = textBackground(raster, t.box);
    textBg.set(t, bg);
    for (let row = rowOf(t.box.y0); row <= rowOf(t.box.y1); row++) {
      for (let col = colOf(t.box.x0); col <= colOf(t.box.x1); col++) {
        grid[row]![col] = { ch: shade(lumaOf(bg)), glyph: false, fg: bg, bg, top: bg, bottom: bg };
      }
    }
  }
  const drawn: Bounds[] = [];
  // Largest first, so a smaller shape is drawn over the one that holds it.
  for (const s of [...shapes].sort((a, b) => area(b.box) - area(a.box))) {
    const color = rgbOfHex(s.color);
    const c0 = colOf(s.box.x0);
    const c1 = colOf(s.box.x1);
    const r0 = rowOf(s.box.y0);
    const r1 = rowOf(s.box.y1);
    if (s.kind === "line") {
      if (s.orientation === "horizontal") for (let col = c0; col <= c1; col++) draw(rowOf((s.box.y0 + s.box.y1) / 2), col, "─", color);
      else for (let row = r0; row <= r1; row++) draw(row, colOf((s.box.x0 + s.box.x1) / 2), "│", color);
      continue;
    }
    if (s.kind !== "outline" || c1 - c0 < 1 || r1 - r0 < 1) continue;
    const g = NESTED_FRAME_GAP;
    if (drawn.some((d) => s.box.x0 - d.x0 <= g && s.box.y0 - d.y0 <= g && d.x1 - s.box.x1 <= g && d.y1 - s.box.y1 <= g && contains(d, s.box))) continue;
    drawn.push(s.box);
    for (let col = c0; col <= c1; col++) {
      draw(r0, col, "─", color);
      draw(r1, col, "─", color);
    }
    for (let row = r0; row <= r1; row++) {
      draw(row, c0, "│", color);
      draw(row, c1, "│", color);
    }
    const round = (i: number) => (s.radius?.[i] ?? 0) >= 3;
    draw(r0, c0, round(0) ? "╭" : "┌", color);
    draw(r0, c1, round(1) ? "╮" : "┐", color);
    draw(r1, c1, round(2) ? "╯" : "┘", color);
    draw(r1, c0, round(3) ? "╰" : "└", color);
  }
  // Text last, on its box's middle row, from its left edge, in its own ink.
  for (const t of texts) {
    const row = rowOf((t.box.y0 + t.box.y1) / 2);
    const bg = textBg.get(t)!;
    const ink: RGB = t.ink ? rgbOfHex(t.ink) : lumaOf(bg) > 128 ? [0, 0, 0] : [255, 255, 255];
    // A wide character takes two columns: it sits in the first, and the
    // second holds nothing, so every line keeps the picture's width.
    let col = colOf(t.box.x0);
    for (const c of t.text) {
      const w = charWidth(c);
      if (col + w > cols) break;
      draw(row, col, c, ink);
      grid[row]![col]!.bg = bg;
      if (w === 2) {
        draw(row, col + 1, "", ink);
        grid[row]![col + 1]!.bg = bg;
      }
      col += w;
    }
  }

  const plain = grid.map((line) => line.map((c) => c.ch).join("").trimEnd()).join("\n");
  const esc = (fg: RGB, bg: RGB) => `\x1b[38;2;${fg[0]};${fg[1]};${fg[2]}m\x1b[48;2;${bg[0]};${bg[1]};${bg[2]}m`;
  const color = grid
    .map((line) => line.map((c) => (c.glyph ? (c.ch === "" ? "" : `${esc(c.fg, c.bg)}${c.ch}`) : `${esc(c.top, c.bottom)}▀`)).join("") + "\x1b[0m")
    .join("\n");
  return { plain, color };
}
