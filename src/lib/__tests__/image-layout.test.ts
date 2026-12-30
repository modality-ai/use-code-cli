import { describe, expect, it } from "bun:test";
import { charWidth } from "modality-cli-kit";
import { buildLayout, describeItem, renderLayout, renderPicture, type LayoutText } from "../image-layout";
import { createRaster, fillBounds } from "../pixels";
import type { Shape } from "../image-shapes";
import { named } from "./named-cases";

const shape = (kind: Shape["kind"], color: string, x0: number, y0: number, x1: number, y1: number, extra: Partial<Shape> = {}): Shape => ({
  kind,
  color,
  box: { x0, y0, x1, y1 },
  pixels: (x1 - x0 + 1) * (y1 - y0 + 1),
  ...extra,
});
const text = (t: string, x0: number, y0: number, x1: number, y1: number, confidence = 1): LayoutText => ({ text: t, confidence, box: { x0, y0, x1, y1 }, ink: "#1d1d1b" });

describe("buildLayout", () => {
  const sheet = shape("fill", "#ffffff", 0, 66, 374, 666, { radius: [19, 19, 0, 0] });
  const button = shape("outline", "#c8c6be", 271, 262, 350, 305, { stroke: 1, fill: "#ffffff", radius: [16, 16, 16, 16] });
  const glyph = shape("area", "#1d1d1b", 285, 279, 292, 292, { coverage: 0.3 }); // a stroke of the "1" in "14"

  it("puts each item under the smallest shape that holds it, siblings in reading order", () => {
    const layout = buildLayout([sheet, button, glyph], [text("14", 283, 278, 337, 294), text("Capture browser", 14, 98, 162, 116)], 40);
    expect(renderLayout(layout)).toEqual([
      "fill    #ffffff r=19/19/0/0 [0,66 → 374,666] 375x601",
      '  text    "Capture browser" #1d1d1b [14,98 → 162,116] 149x19',
      "  box     #ffffff border #c8c6be 1px r=16 [271,262 → 350,305] 80x44",
      '    text    "14" #1d1d1b [283,278 → 337,294] 55x17',
    ]);
  });

  it("drops glyph strokes inside a text box and counts the shapes left out", () => {
    const extra = [1, 2, 3].map((i) => shape("line", "#c8c6be", 0, 600 + i * 10, 374, 600 + i * 10, { stroke: 1, orientation: "horizontal" }));
    const layout = buildLayout([sheet, button, glyph, ...extra], [text("14", 283, 278, 337, 294)], 3);
    const lines = renderLayout(layout).join("\n");
    expect(lines).not.toContain("area");
    expect(layout.omitted).toBe(2);
  });
});

describe("buildLayout: reading order", () => {
  it("reads a row left to right even when its items start a pixel apart", () => {
    const lines = renderLayout(buildLayout([], [text("Uploads", 305, 9, 353, 22), text("Sessions", 7, 10, 61, 22), text("Projects", 77, 9, 127, 22)], 40));
    expect(lines.map((l) => /"([^"]+)"/.exec(l)![1])).toEqual(["Sessions", "Projects", "Uploads"]);
  });
});

describe("buildLayout: glyphs vs badges", () => {
  it("keeps a solid badge behind text, drops an ink-coloured piece of a letter", () => {
    const badge = shape("fill", "#e1efee", 25, 275, 69, 299, { radius: [5, 5, 5, 5] });
    const letterPiece = shape("fill", "#1d1d1b", 30, 280, 33, 292, { radius: [0, 0, 0, 0] }); // a 4px stem
    const lines = renderLayout(buildLayout([badge, letterPiece], [text("Page", 27, 277, 67, 297)], 40));
    expect(lines).toEqual(["fill    #e1efee r=5 [25,275 → 69,299] 45x25", '  text    "Page" #1d1d1b [27,277 → 67,297] 41x21']);
  });
});

describe("buildLayout: what survives the cut", () => {
  it("keeps a checkbox-sized solid in the text's ink: it is a control, not a letter", () => {
    const checkbox = shape("fill", "#1d1d1b", 217, 625, 231, 640, { radius: [2, 2, 2, 2] });
    const lines = renderLayout(buildLayout([checkbox], [text("Attach screenshot", 215, 625, 363, 643)], 40));
    expect(lines).toContain("fill    #1d1d1b r=2 [217,625 → 231,640] 15x16");
  });

  it("ranks a long 1px divider by its length, ahead of small boxes", () => {
    const divider = shape("line", "#c8c6be", 205, 567, 205, 590, { stroke: 1, orientation: "vertical" });
    const chips = [1, 2].map((i) => shape("fill", "#e1efee", i * 20, 0, i * 20 + 9, 9, { radius: [0, 0, 0, 0] }));
    const layout = buildLayout([...chips, divider], [], 1);
    expect(renderLayout(layout)[0]).toContain("line    #c8c6be 1px vertical");
    expect(layout.omitted).toBe(2);
  });
});

describe("describeItem", () => {
  it("names each kind the way a redraw needs it, a low OCR confidence included", async () => {
    await named("names each kind the way a redraw needs it", async () => {
      expect(describeItem({ type: "shape", shape: shape("outline", "#2d6360", 14, 317, 360, 535, { stroke: 2, radius: [18, 18, 18, 18] }) })).toBe("outline #2d6360 2px r=18 [14,317 → 360,535] 347x219");
      expect(describeItem({ type: "shape", shape: shape("line", "#c8c6be", 0, 130, 374, 130, { stroke: 1, orientation: "horizontal" }) })).toBe("line    #c8c6be 1px horizontal [0,130 → 374,130] 375x1");
      expect(describeItem({ type: "shape", shape: shape("fill", "#999999", 0, 0, 374, 31, { radius: [0, 0, 0, 0] }) })).toBe("fill    #999999 [0,0 → 374,31] 375x32");
      expect(describeItem({ type: "shape", shape: shape("area", "#ffffff", 0, 131, 374, 543, { coverage: 0.36 }) })).toBe("area    #ffffff covering 36% [0,131 → 374,543] 375x413");
    });
    await named("shows a low OCR confidence and keeps the text exactly as read", async () => {
      expect(describeItem({ type: "text", text: { ...text("1 Parent", 34, 571, 96, 587, 0.5), ink: null } })).toBe('text    "1 Parent" [34,571 → 96,587] 63x17 (confidence 0.50)');
    });
  });
});

describe("renderPicture", () => {
  // 80x36 px, 4 px per column -> 20 columns x 4 rows (9 px per row).
  const raster = createRaster(80, 36, () => [255, 255, 255]);
  fillBounds(raster, { x0: 0, y0: 0, x1: 79, y1: 8 }, [150, 150, 150]); // a dimmed bar
  const frame = shape("outline", "#c8c6be", 4, 9, 75, 35, { stroke: 1, radius: [8, 8, 8, 8] });
  const title = { ...text("Hi", 8, 0, 20, 8), ink: "#1d1d1b" };
  const label = { ...text("Paste", 12, 18, 40, 26), ink: "#1d1d1b" };

  it("writes text where it sits, draws measured frames, shades the rest", () => {
    const picture = renderPicture(raster, buildLayout([frame], [title, label], 40), { cols: 20 }).plain;
    expect(picture.split("\n")).toEqual([
      "▓▓Hi▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓", // the bar is what stands furthest from the white page; text cleared to it, not blank
      " ╭────────────────╮", // x 4..75 -> columns 1..18
      " │ Paste          │",
      " ╰────────────────╯",
    ]);
  });

  it("draws two frames a few px apart once, as the outer one", () => {
    const inner = shape("outline", "#2d6360", 6, 11, 73, 33, { stroke: 2, radius: [0, 0, 0, 0] });
    const picture = renderPicture(raster, buildLayout([frame, inner], [], 40), { cols: 20 }).plain;
    expect(picture.split("\n")[1]).toBe(" ╭────────────────╮");
    expect(picture).not.toContain("┌");
  });
});

describe("renderPicture: wide text and dark themes", () => {
  it("gives a CJK character two columns, so the rest of the line stays in place", () => {
    expect(charWidth("螢".codePointAt(0)!)).toBe(2);
    expect(charWidth("（".codePointAt(0)!)).toBe(2);
    expect(charWidth("a".codePointAt(0)!)).toBe(1);
    // Emoji take two terminal columns too, or the picture's rows go out of line.
    expect(charWidth("😀".codePointAt(0)!)).toBe(2);
    expect(charWidth("🚀".codePointAt(0)!)).toBe(2);
    const raster = createRaster(80, 18, () => [255, 255, 255]);
    const lines = renderPicture(raster, buildLayout([], [{ ...text("螢幕1", 4, 0, 40, 8), ink: "#000000" }], 40), { cols: 20 }).plain.split("\n");
    expect(lines[0]).toBe(" 螢幕1");
    // In the terminal, "螢幕" covers columns 1-4, so "1" lands in column 5.
    expect([...lines[0]!].reduce((w, c) => w + charWidth(c.codePointAt(0)!), 0)).toBe(6);
  });

  it("the background is found on textured and dark panels, and left blank", async () => {
    await named("clears text to its real background on a textured panel, not to its ink", async () => {
      // A frosted dark panel: every background pixel a little different; the
      // letters all one exact white, so the box's most common colour is the ink.
      const raster = createRaster(80, 18, (x, y) => ((x * 7 + y * 13) % 9 < 1 && x > 8 && x < 40 && y > 1 && y < 8 ? [255, 255, 255] : [55 + ((x * 31 + y * 17) % 11), 60, 66]));
      const label = { ...text("Hi", 8, 1, 40, 8), ink: "#ffffff" };
      const lines = renderPicture(raster, buildLayout([], [label], 40), { cols: 20 }).plain.split("\n");
      expect(lines[0]).toBe("  Hi"); // cleared to the panel (the background: blank), not shaded as white
    });
    await named("leaves a dark theme's background blank and shades what stands apart from it", async () => {
      // Dark page, a lighter panel in the middle.
      const raster = createRaster(80, 36, (x, y) => (x >= 20 && x < 60 && y >= 9 && y < 27 ? [70, 70, 75] : [30, 30, 32]));
      const lines = renderPicture(raster, buildLayout([], [], 40), { cols: 20 }).plain.split("\n");
      expect(lines[0]).toBe("");
      expect(lines[1]).toBe("     ▓▓▓▓▓▓▓▓▓▓");
    });
  });
});
