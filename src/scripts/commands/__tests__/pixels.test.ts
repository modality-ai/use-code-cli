import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCLICommandArgs } from "modality-cli-kit";
import { countDifferentPixels, createRaster, decodeExact, encodeBmp, fillBounds, type DecodeResult, type RGB } from "../../../lib/pixels";
import { pixelsCommand, type PixelsDeps } from "../pixels";
import { named } from "../../../lib/__tests__/named-cases";

const RED: RGB = [255, 0, 0];
const WHITE: RGB = [255, 255, 255];

/** A real BMP on disk: 40x30 white with a 10x5 red rectangle at (7,3)-(16,7). */
const dir = mkdtempSync(join(tmpdir(), "pixels-command-"));
const imagePath = join(dir, "shot.bmp");
const rect = { x0: 7, y0: 3, x1: 16, y1: 7 };
{
  const raster = createRaster(40, 30, () => WHITE);
  fillBounds(raster, rect, RED);
  writeFileSync(imagePath, encodeBmp(raster));
}
const realDecode = async (path: string): Promise<DecodeResult> => {
  const { decodeImageFile } = await import("../../../lib/pixels");
  return decodeImageFile(path, async (cmd) => {
    // Stand in for sips: copy the BMP fixture the command asked for.
    const out = cmd[cmd.indexOf("--out") + 1]!;
    const { copyFileSync } = await import("node:fs");
    copyFileSync(path, out);
    return { exitCode: 0, stderr: "" };
  });
};

let logSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
});

const run = (args: Record<string, unknown>, deps: PixelsDeps = {}) =>
  pixelsCommand.create!({ decode: realDecode, isJsonMode: () => false, supportsColor: () => false, readText: async () => ({ ok: true, lines: [] }), ...deps })(args as any) as Promise<any>;

const parse = (...argv: string[]) => validateCLICommandArgs(pixelsCommand as any, argv).data;

describe("pixels: core reader", () => {
  it("reports the exact bbox and count of a known solid rectangle", async () => {
    const r = await run({ target: imagePath, color: "255,0,0", tolerance: 0 });
    expect(r.success).toBe(true);
    expect(r.data.bbox).toEqual([7, 3, 16, 7]);
    expect(r.data.matched).toBe(50);
    expect(r.data.size).toEqual([40, 30]);
    expect(r.data.art).toContain("#");
  });

  it("a wrong threshold returns empty, and --control still reports the forced overlap", async () => {
    const empty = await run({ target: imagePath, color: "0,0,255", tolerance: 10 });
    expect(empty.data.bbox).toBeNull();
    expect(empty.data.matched).toBe(0);

    const controlled = await run({ target: imagePath, color: "0,0,255", tolerance: 10, control: true });
    expect(controlled.success).toBe(true);
    expect(controlled.data.control.ok).toBe(true);
    expect(controlled.data.control.read).not.toBeNull();
  });

  it("--calibrate proves the reader, and fails loudly when it cannot read its own target", async () => {
    await named("--calibrate proves the reader on a known target", async () => {
      const r = await run({ target: imagePath, calibrate: true });
      expect(r.success).toBe(true);
      expect(r.data.calibration.ok).toBe(true);
      expect(r.data.calibration.read).toEqual(r.data.calibration.expected);
    });
    logSpy.mockClear();
    await named("fails loudly when calibration cannot read its own target", async () => {
      const broken: PixelsDeps = {
        calibrate: () => ({ ok: false, expected: { x0: 1, y0: 1, x1: 2, y1: 2 }, read: null, detail: "the known target was written but not detected" }),
      };
      const r = await run({ target: imagePath, calibrate: true }, broken);
      expect(r.success).toBe(false);
      expect(r.message).toContain("Self-check FAILED");
    });
  });

  it("without --color: palette, luminance and every pixel in the data, nothing saved", async () => {
    await named("without --color reports a palette and a luminance map", async () => {
      const r = await run({ target: imagePath });
      expect(r.data.palette[0].hex).toBe("#ffffff");
      expect(r.data.luminance.length).toBeGreaterThan(0);
      expect(r.data.bbox).toBeNull();
    });
    logSpy.mockClear();
    await named("without --color the data carries every pixel losslessly, and decoding it gives the identical image", async () => {
      const r = await run({ target: imagePath });
      expect(r.success).toBe(true);
      const source = createRaster(40, 30, () => WHITE);
      fillBounds(source, rect, RED);
      expect(countDifferentPixels(source, decodeExact(r.data.exact)!)).toBe(0);
      // The lossless text is for --json readers; the screen shows the picture.
      expect(String(logSpy.mock.calls.at(-1)![0])).not.toContain("PIXT1");
    });
    logSpy.mockClear();
    await named("saves no exact file by default: the exact text is in the output, the disk copy is not written", async () => {
      const r = await run({ target: imagePath });
      expect(r.success).toBe(true);
      expect(r.data.exact).not.toBeNull();
      expect(r.data.exactFile).toBeNull();
      expect(existsSync(join(dir, "shot.pixt"))).toBe(false);
      const printed = String(logSpy.mock.calls.at(-1)![0]);
      expect(printed).not.toContain("every pixel, saved exactly:");
    });
  });

  it("--exact saves the exact block beside the image, off stdout, and the saved file decodes back with 0 differing pixels", async () => {
    const r = await run({ target: imagePath, exact: true });
    const saved = join(dir, "shot.pixt");
    expect(r.data.exactFile.path).toBe(saved);
    expect(r.data.exactFile.different).toBe(0);
    expect(r.data.exactFile.colors).toBe(2);
    const text = readFileSync(saved, "utf8");
    expect(text.startsWith("PIXT1 40x30 colors=2\n")).toBe(true); // no report indent in the file
    const source = createRaster(40, 30, () => WHITE);
    fillBounds(source, rect, RED);
    expect(countDifferentPixels(source, decodeExact(text)!)).toBe(0);

    const printed = String(logSpy.mock.calls.at(-1)![0]);
    expect(printed).not.toContain("PIXT1");
    const line = printed.split("\n").find((l) => l.startsWith("every pixel, saved exactly:"))!;
    expect(line).toContain(saved);
    expect(line).toContain("2 colors");
    expect(line).toContain("checked: read back from the file, 0 pixels differ");
  });

  it("says plainly the exact file was NOT verified when it cannot be written", async () => {
    const locked = mkdtempSync(join(tmpdir(), "pixels-locked-"));
    const lockedImage = join(locked, "shot.bmp");
    writeFileSync(lockedImage, readFileSync(imagePath));
    chmodSync(locked, 0o500);
    try {
      const r = await run({ target: lockedImage, exact: true });
      expect(r.success).toBe(true);
      expect(r.data.exactFile.different).toBeNull();
      expect(existsSync(join(locked, "shot.pixt"))).toBe(false);
      const line = String(logSpy.mock.calls.at(-1)![0]).split("\n").find((l) => l.startsWith("every pixel, saved exactly:"))!;
      expect(line).toContain("NOT checked (not written:");
      expect(line).not.toContain("0 pixels differ");
    } finally {
      chmodSync(locked, 0o700);
      rmSync(locked, { recursive: true, force: true });
    }
  });

  it("--color is a single-colour read: no exact block or file, no OCR, no layout", async () => {
    await named("--color mode writes no exact file", async () => {
      const colorDir = mkdtempSync(join(tmpdir(), "pixels-color-"));
      const colorImage = join(colorDir, "shot.bmp");
      writeFileSync(colorImage, readFileSync(imagePath));
      const r = await run({ target: colorImage, color: "255,0,0" });
      expect(r.data.exactFile).toBeNull();
      expect(existsSync(join(colorDir, "shot.pixt"))).toBe(false);
      rmSync(colorDir, { recursive: true, force: true });
    });
    logSpy.mockClear();
    await named("--color mode stays a single-colour read with no exact block", async () => {
      const r = await run({ target: imagePath, color: "255,0,0" });
      expect(r.data.exact).toBeNull();
    });
    logSpy.mockClear();
    await named("--color mode runs no OCR and lists no layout", async () => {
      let called = false;
      const r = await run({ target: imagePath, color: "255,0,0" }, { readText: async () => ((called = true), { ok: true, lines: [] }) });
      expect(called).toBe(false);
      expect(r.data.layout).toBeNull();
      expect(r.data.text).toBeNull();
    });
  });

  it("--ocr lists the words, or says why they were not read", async () => {
    await named("text: OCR lines are listed in the layout, inside the shape that holds them, with their colour", async () => {
      // The fixture's red rectangle (7,3)-(16,7) holds a "word" OCR read there.
      const r = await run(
        { target: imagePath, ocr: true },
        { readText: async () => ({ ok: true, lines: [{ text: "Hi", confidence: 1, box: { x0: 8, y0: 4, x1: 15, y1: 6 } }] }) },
      );
      expect(r.data.text.lines).toEqual([{ text: "Hi", confidence: 1, box: { x0: 8, y0: 4, x1: 15, y1: 6 }, ink: null }]);
      // The measured details are data (--json); the screen shows the picture.
      expect(r.data.layout).toContain("  fill    #ff0000 [7,3 → 16,7] 10x5");
      expect(r.data.layout).toContain('    text    "Hi" [8,4 → 15,6] 8x3');
      const printed = String(logSpy.mock.calls.at(-1)![0]);
      expect(printed).not.toContain("fill    #ff0000");
      expect(printed).toContain("Hi");
    });
    logSpy.mockClear();
    await named("text: says plainly when OCR finds nothing, with no empty section", async () => {
      const r = await run({ target: imagePath, ocr: true }, { readText: async () => ({ ok: true, lines: [] }) });
      expect(r.data.text).toEqual({ lines: [] });
      const printed = String(logSpy.mock.calls.at(-1)![0]);
      expect(printed).not.toContain("words not read");
    });
    logSpy.mockClear();
    await named("text: an OCR failure is reported as not read, and the layout of shapes still comes", async () => {
      const r = await run({ target: imagePath, ocr: true }, { readText: async () => ({ ok: false, error: "Reading text needs macOS Vision; it is not available on linux." }) });
      const printed = String(logSpy.mock.calls.at(-1)![0]);
      expect(printed).toContain("words not read: Reading text needs macOS Vision; it is not available on linux.");
      expect(r.data.layout).toContain("  fill    #ff0000 [7,3 → 16,7] 10x5");
      expect(r.success).toBe(true);
    });
    logSpy.mockClear();
    await named("text: a throwing OCR never escapes the command", async () => {
      const r = await run({ target: imagePath, ocr: true }, { readText: async () => { throw new Error("boom"); } });
      expect(r.success).toBe(true);
      expect(r.data.text).toEqual({ error: "boom" });
    });
  });

  it("the picture is the image as text, in place of the luminance map", async () => {
    const r = await run({ target: imagePath, exact: true, ocr: true }, { readText: async () => ({ ok: true, lines: [{ text: "Hi", confidence: 1, box: { x0: 20, y0: 18, x1: 30, y1: 26 } }] }) });
    const printed = String(logSpy.mock.calls.at(-1)![0]).split("\n");
    // One header line, the picture itself unindented, then where every pixel is kept.
    expect(printed[0]).toBe(`${imagePath} (40x30 px; the words were read by text recognition and may be wrong where letters or icons look alike)`);
    expect(printed.slice(1, 4)).toEqual([" ░▓▓░", "", "     Hi"]);
    expect(printed[4]).toStartWith("every pixel, saved exactly:");
    expect(printed).toHaveLength(5);
    // 40x30 px -> 10 columns x 3 rows of 10 px. The red block (x 7..16, y 3..7)
    // fills columns 2-3 of row 0 (the furthest from the white page: densest)
    // and grazes 1 and 4; "Hi" sits at column 5, row 2.
    expect(r.data.picture.split("\n")).toEqual([" ░▓▓░", "", "     Hi"]);
  });

  it("colour escapes are printed for a colour terminal only", async () => {
    await named("a colour terminal gets the same picture in real colour: half blocks, and the text in its place", async () => {
      await run({ target: imagePath, ocr: true }, { supportsColor: () => true, readText: async () => ({ ok: true, lines: [{ text: "Hi", confidence: 1, box: { x0: 20, y0: 18, x1: 30, y1: 26 } }] }) });
      const printed = String(logSpy.mock.calls.at(-1)![0]);
      expect(printed).toContain("\x1b[38;2;");
      expect(printed).toContain("▀");
      // "H" and "i" are drawn as characters, in a dark ink on the white they sit on.
      expect(printed).toContain("\x1b[38;2;0;0;0m\x1b[48;2;255;255;255mH");
    });
    logSpy.mockClear();
    await named("piped output never carries colour escapes", async () => {
      await run({ target: imagePath }, { supportsColor: () => false });
      expect(String(logSpy.mock.calls.at(-1)![0])).not.toContain("\x1b[");
    });
  });

  it("runs no OCR unless --ocr is given, and then says so on the first line", async () => {
    let calls = 0;
    const readText = async () => ((calls++), { ok: true as const, lines: [{ text: "Hi", confidence: 1, box: { x0: 20, y0: 18, x1: 30, y1: 26 } }] });
    const plain = await run({ target: imagePath }, { readText });
    expect(calls).toBe(0);
    expect(plain.data.text).toBeNull();
    const plainOut = String(logSpy.mock.calls.at(-1)![0]).split("\n");
    expect(plainOut[0]).toBe(`${imagePath} (40x30 px)`);
    expect(plainOut.join("\n")).not.toContain("Hi");

    await run({ target: imagePath, ocr: true }, { readText });
    expect(calls).toBe(1);
    expect(String(logSpy.mock.calls.at(-1)![0]).split("\n")[0]).toContain("the words were read by text recognition and may be wrong where letters or icons look alike");
  });

  it("the CLI parses the path and the flags", async () => {
    await named("--ocr parses as a flag", async () => {
      expect(parse(imagePath, "--ocr").ocr).toBe(true);
      expect(parse(imagePath).ocr).toBe(false);
    });
    logSpy.mockClear();
    await named("works from a positional path exactly like --target", async () => {
      expect(parse(imagePath).target).toBe(imagePath);
      expect(parse("--tolerance", "5").tolerance).toBe(5);
      expect(parse("--grid", "4x8").grid).toBe("4x8");
    });
  });

  it("--grid sets the art cell size", async () => {
    const r = await run({ target: imagePath, color: "255,0,0", grid: "5x5" });
    // 10x5 target at 5x5 cells = 2 cols x 1 row
    expect(r.data.art).toBe("##");
    expect(r.data.grid).toBe("5x5");
  });
});

describe("pixels: failures", () => {
  it("rejects a missing path, a bad colour and a bad grid", async () => {
    expect((await run({ target: join(dir, "nope.png") })).message).toContain("No readable image file");
    expect((await run({ target: imagePath, color: "red" })).message).toContain("Invalid --color");
    expect((await run({ target: imagePath, grid: "0x8" })).message).toContain("Invalid --grid");
    expect((await run({})).message).toContain("Image path required");
  });

  it("a decoder that fails or throws is reported", async () => {
    await named("surfaces a decoder failure instead of an empty result", async () => {
      const r = await run({ target: imagePath }, { decode: async () => ({ ok: false, error: "sips could not read it" }) });
      expect(r.success).toBe(false);
      expect(r.message).toBe("sips could not read it");
    });
    logSpy.mockClear();
    await named("a throwing decoder never escapes the command", async () => {
      const r = await run({ target: imagePath }, {
        decode: async () => {
          throw new Error("boom");
        },
      });
      expect(r.success).toBe(false);
      expect(r.message).toBe("boom");
    });
  });
});

describe("pixels: --explain", () => {
  it("--explain asks the session, reports its answer or error, and only runs when asked", async () => {
    await named("prints the session's explanation and the follow-up hint", async () => {
      const calls: string[] = [];
      const r = await run(
        { target: imagePath, explain: true },
        {
          explain: async (path) => {
            calls.push(path);
            return { ok: true, path, session: "explain-image", reply: "A red rectangle on white." };
          },
        },
      );
      expect(r.success).toBe(true);
      expect(calls).toEqual([imagePath]);
      const printed = logSpy.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
      expect(printed).toContain("A red rectangle on white.");
      expect(printed).toContain('use-code-cli talk explain-image "your question"');
    });
    logSpy.mockClear();
    await named("reports the error when the session cannot answer, and still succeeds", async () => {
      const r = await run(
        { target: imagePath, explain: true },
        { explain: async (path) => ({ ok: false, path, session: "explain-image", error: "No reply within 60s" }) },
      );
      expect(r.success).toBe(true);
      const printed = logSpy.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
      expect(printed).toContain("No reply within 60s");
      expect(printed).toContain("talk explain-image");
    });
    logSpy.mockClear();
    await named("puts the explanation in the JSON data, not in the printed report", async () => {
      const r = await run(
        { target: imagePath, explain: true },
        {
          isJsonMode: () => true,
          explain: async (path) => ({ ok: true, path, session: "explain-image", reply: "Red box." }),
        },
      );
      expect(r.success).toBe(true);
      expect(r.data.explain).toEqual({ ok: true, path: imagePath, session: "explain-image", reply: "Red box." });
      expect(r.data.explainHint).toContain("talk explain-image");
      expect(logSpy).not.toHaveBeenCalled();
    });
    logSpy.mockClear();
    await named("does not touch the session when --explain is absent", async () => {
      let called = false;
      await run({ target: imagePath }, { explain: async (path) => { called = true; return { ok: true, path, session: "explain-image" }; } });
      expect(called).toBe(false);
    });
  });
});
