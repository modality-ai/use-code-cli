import { describe, expect, it } from "bun:test";
import {
  asciiArt,
  boundsArray,
  calibrate,
  colorMap,
  containsBounds,
  countDifferentPixels,
  createRaster,
  decodeExact,
  dominantColors,
  encodeExact,
  fillBounds,
  luminanceMap,
  matchColor,
  parseBmp,
  parseColor,
  parseGrid,
  positiveControl,
  type RGB,
} from "../pixels";
import { named } from "./named-cases";

const RED: RGB = [255, 0, 0];
const BLUE: RGB = [0, 0, 255];
const WHITE: RGB = [255, 255, 255];

/** A 40x30 white raster with a solid 10x5 red rectangle at (7,3)-(16,7). */
function knownRect() {
  const raster = createRaster(40, 30, () => WHITE);
  const bounds = { x0: 7, y0: 3, x1: 16, y1: 7 };
  fillBounds(raster, bounds, RED);
  return { raster, bounds };
}

describe("matchColor", () => {
  it("reports the exact inclusive bbox of a known solid rectangle", () => {
    const { raster, bounds } = knownRect();
    const m = matchColor(raster, RED, 0);
    expect(m.matched).toBe(10 * 5);
    expect(m.bounds).toEqual(bounds);
    expect(boundsArray(m.bounds)).toEqual([7, 3, 16, 7]);
  });

  it("a pixel matches when every channel is within the tolerance", async () => {
    await named("a wrong threshold returns empty", async () => {
      const { raster } = knownRect();
      expect(matchColor(raster, BLUE, 10).bounds).toBeNull();
      expect(matchColor(raster, RED, 10).matched).toBe(50);
      // Near-red with a small tolerance still matches; with 0 it does not.
      const near = createRaster(4, 1, () => [250, 8, 8] as RGB);
      expect(matchColor(near, RED, 10).bounds).toEqual({ x0: 0, y0: 0, x1: 3, y1: 0 });
      expect(matchColor(near, RED, 0).bounds).toBeNull();
    });
    await named("tolerance is per channel, not summed", async () => {
      const raster = createRaster(1, 1, () => [105, 105, 105] as RGB);
      expect(matchColor(raster, [100, 100, 100], 5).matched).toBe(1);
      expect(matchColor(raster, [100, 100, 100], 4).matched).toBe(0);
    });
  });
});

describe("positiveControl", () => {
  it("the forced overlap is reported even when the target is absent", async () => {
    await named("still reports the forced overlap when the target is absent", async () => {
      const raster = createRaster(20, 20, () => WHITE);
      expect(matchColor(raster, RED, 0).bounds).toBeNull();
      const control = positiveControl(raster, RED, 0);
      expect(control.ok).toBe(true);
      expect(containsBounds(control.read!, control.expected)).toBe(true);
    });
    await named("works with no --color by controlling a default feature colour", async () => {
      const control = positiveControl(createRaster(8, 8, () => WHITE), null, 0);
      expect(control.ok).toBe(true);
    });
  });
});

describe("calibrate", () => {
  it("writes a known target, reads it back exactly and rejects an absent colour", () => {
    const c = calibrate();
    expect(c.ok).toBe(true);
    expect(c.read).toEqual(c.expected);
  });
});

describe("parseBmp", () => {
  it("reads 24-bit bottom-up and rejects junk", () => {
    // Hand-built 2x2 24-bit BMP, row-padded: top row red, bottom row blue.
    const stride = 8; // 2 * 3 = 6 -> padded to 8
    const dataOffset = 54;
    const b = Buffer.alloc(dataOffset + stride * 2);
    b.write("BM", 0, "ascii");
    b.writeUInt32LE(dataOffset, 10);
    b.writeInt32LE(2, 18);
    b.writeInt32LE(2, 22);
    b.writeUInt16LE(24, 28);
    // bottom-up: the last row in the file is the top row of the image
    const put = (row: number, r: number, g: number, bl: number) => {
      for (let x = 0; x < 2; x++) {
        const at = dataOffset + row * stride + x * 3;
        b[at] = bl;
        b[at + 1] = g;
        b[at + 2] = r;
      }
    };
    put(0, 0, 0, 255); // bottom row: blue
    put(1, 255, 0, 0); // top row: red
    const raster = parseBmp(b)!;
    expect([raster.width, raster.height]).toEqual([2, 2]);
    expect(Array.from(raster.data.subarray(0, 4))).toEqual([255, 0, 0, 255]);
    expect(Array.from(raster.data.subarray(8, 12))).toEqual([0, 0, 255, 255]);

    expect(parseBmp(new Uint8Array(10))).toBeNull();
    expect(parseBmp(Buffer.from("not a bitmap, but long enough to hold a header!"))).toBeNull();
  });
});

describe("dominantColors", () => {
  it("ranks by count and reports the bucket's mean colour", () => {
    const raster = createRaster(10, 10, (x, y) => (x < 7 ? WHITE : [0, 0, 0] as RGB));
    const palette = dominantColors(raster, 2);
    expect(palette[0]!.hex).toBe("#ffffff");
    expect(palette[0]!.count).toBe(70);
    expect(palette[0]!.share).toBeCloseTo(0.7);
    expect(palette[1]!.hex).toBe("#000000");
    expect(palette[1]!.count).toBe(30);
  });
});

describe("luminanceMap", () => {
  it("maps dark to space and bright to @, with no more cells than pixels", async () => {
    await named("never makes more cells than pixels, so no empty cell reads as black", async () => {
      const raster = createRaster(4, 2, () => [255, 255, 255]);
      const map = luminanceMap(raster, { cols: 80, rows: 10 });
      expect([map.cols, map.rows]).toEqual([4, 2]);
      expect(map.art).toBe("@@@@\n@@@@");
    });
    await named("renders dark as space and bright as @", async () => {
      const raster = createRaster(8, 4, (x) => (x < 4 ? [0, 0, 0] as RGB : WHITE));
      const map = luminanceMap(raster, { cols: 2, rows: 1 });
      expect(map.art).toBe(" @");
    });
  });
});

describe("colorMap", () => {
  it("one truecolour half-block per cell, two pixel rows per text row", async () => {
    await named("emits one truecolour half-block per cell, carrying the real RGB", async () => {
      // Left half red, right half blue; 2 columns, 2 rows -> 1 text row.
      const raster = createRaster(2, 2, (x) => (x === 0 ? [255, 0, 0] as RGB : BLUE));
      const map = colorMap(raster, { cols: 2, rows: 1 });
      expect(map.cols).toBe(2);
      expect(map.rows).toBe(1);
      const lines = map.art.split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]!).toContain("\x1b[38;2;255;0;0m");
      expect(lines[0]!).toContain("\x1b[38;2;0;0;255m");
      expect(lines[0]!.match(/▀/g)).toHaveLength(2);
      expect(lines[0]!.endsWith("\x1b[0m")).toBe(true);
    });
    await named("keeps two pixel rows per text row, so detail is not halved", async () => {
      const raster = createRaster(1, 4, (x, y) => (y < 2 ? WHITE : [0, 0, 0] as RGB));
      const one = colorMap(raster, { cols: 1, rows: 1 }).art;
      // top half white as foreground, bottom half black as background
      expect(one).toContain("\x1b[38;2;255;255;255m\x1b[48;2;0;0;0m▀");
    });
  });
});

describe("asciiArt", () => {
  it("marks full cells #, partial cells + and empty cells blank", () => {
    const raster = createRaster(4, 2, (x) => (x < 2 ? RED : WHITE));
    // one 2x2 cell over the red half is full, the other has none
    expect(asciiArt(raster, RED, 0, { x0: 0, y0: 0, x1: 3, y1: 1 }, 2, 2)).toBe("# ");
    // a 4-wide cell straddling the edge: 4 of 8 px match -> exactly half -> #
    expect(asciiArt(raster, RED, 0, { x0: 0, y0: 0, x1: 3, y1: 1 }, 4, 2)).toBe("#");
    // a 3-wide cell: only 2 of its 6 px match -> below half -> +
    const half = createRaster(4, 2, (x, y) => (y === 0 && x < 2 ? RED : WHITE));
    expect(asciiArt(half, RED, 0, { x0: 0, y0: 0, x1: 2, y1: 1 }, 3, 2)).toBe("+");
  });
});

describe("parsing", () => {
  it("parseColor accepts r,g,b and #rrggbb, rejects the rest", () => {
    expect(parseColor("255,0,0")).toEqual([255, 0, 0]);
    expect(parseColor("#ff0000")).toEqual([255, 0, 0]);
    expect(parseColor("ff0000")).toEqual([255, 0, 0]);
    for (const bad of ["", "1,2", "256,0,0", "-1,0,0", "#ff00", "red", "1.5,0,0"]) expect(parseColor(bad)).toBeNull();
  });

  it("parseGrid defaults to 6x12 and rejects zero or junk", () => {
    expect(parseGrid(undefined)).toEqual({ cellWidth: 6, cellHeight: 12 });
    expect(parseGrid("4x8")).toEqual({ cellWidth: 4, cellHeight: 8 });
    for (const bad of ["4", "4x", "0x8", "4x0", "axb"]) expect(parseGrid(bad)).toBeNull();
  });
});

describe("encodeExact / decodeExact", () => {
  it("round-trips every pixel, indented text included", async () => {
    await named("round-trips every pixel, including one-off colours and repeated rows", async () => {
      // Noise in the first rows (every pixel distinct), flat rows below it.
      const raster = createRaster(37, 20, (x, y) => (y < 3 ? [(x * 7) & 255, (y * 91) & 255, (x * y) & 255] : y < 12 ? WHITE : BLUE));
      fillBounds(raster, { x0: 5, y0: 14, x1: 5, y1: 14 }, RED);
      const text = encodeExact(raster);
      const back = decodeExact(text)!;
      expect(back.width).toBe(37);
      expect(back.height).toBe(20);
      expect(countDifferentPixels(raster, back)).toBe(0);
    });
    await named("decodes text that was indented by the report", async () => {
      const { raster } = knownRect();
      const indented = encodeExact(raster).split("\n").map((l) => `            ${l}`).join("\n");
      expect(countDifferentPixels(raster, decodeExact(indented)!)).toBe(0);
    });
  });

  it("writes the documented grammar: exact palette by frequency, runs, = for a repeated row", () => {
    const { raster } = knownRect();
    const lines = encodeExact(raster).split("\n");
    expect(lines[0]).toBe("PIXT1 40x30 colors=2");
    expect(lines[1]).toBe("P 0 #ffffff");
    expect(lines[2]).toBe("P 1 #ff0000");
    expect(lines[3]).toBe("0*40");
    expect(lines[4]).toBe("=");
    expect(lines[3 + 3]).toBe("0*7 1*10 0*23");
    expect(lines[3 + 4]).toBe("=");
    expect(lines).toHaveLength(3 + 30);
  });

  it("rejects malformed text instead of returning a partial image", () => {
    const good = encodeExact(createRaster(3, 2, () => WHITE));
    expect(decodeExact("")).toBeNull();
    expect(decodeExact(good.replace("0*3", "0*4"))).toBeNull(); // row too wide
    expect(decodeExact(good.replace("0*3", "0*2"))).toBeNull(); // row too short
    expect(decodeExact(good.replace("0*3", "9*3"))).toBeNull(); // unknown colour
    expect(decodeExact(good.replace("0*3", "="))).toBeNull(); // = with no row above
    expect(decodeExact(good.split("\n").slice(0, -1).join("\n"))).toBeNull(); // missing row
  });

  it("countDifferentPixels counts RGB changes and refuses a size mismatch", () => {
    const a = createRaster(4, 4, () => WHITE);
    const b = createRaster(4, 4, () => WHITE);
    fillBounds(b, { x0: 1, y0: 1, x1: 2, y1: 1 }, RED);
    expect(countDifferentPixels(a, b)).toBe(2);
    expect(countDifferentPixels(a, createRaster(4, 5))).toBeNull();
  });
});
