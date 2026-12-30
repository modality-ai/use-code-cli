import { describe, expect, it } from "bun:test";
import { SWIFTC_BIN } from "../../config/macos-bins";
import { join } from "node:path";
import { inkColor, OCR_HELPER_HASH, OCR_SWIFTC_MISSING, parseOcrOutput, readingOrder, readText, type OcrDeps, type TextLine } from "../image-text";
import { createRaster, fillBounds } from "../pixels";
import { named } from "./named-cases";

const line = (text: string, x0: number, y0: number, x1: number, y1: number, confidence = 1): TextLine => ({ text, confidence, box: { x0, y0, x1, y1 } });

/** Fake deps: a state dir that is only a string, files in a Set, commands recorded. */
function fakeDeps(onRun: (cmd: string[], files: Set<string>) => { exitCode: number; stdout?: string; stderr?: string }) {
  const files = new Set<string>();
  const calls: string[][] = [];
  const deps: OcrDeps = {
    stateDir: () => "/state",
    exists: (p) => files.has(p),
    mkdir: () => {},
    write: (p) => void files.add(p),
    rename: (from, to) => { files.delete(from); files.add(to); },
    run: async (cmd) => {
      calls.push(cmd);
      const r = onRun(cmd, files);
      return { exitCode: r.exitCode, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    platform: "darwin",
  };
  return { deps, calls, files };
}

const bin = join("/state", "bin", `see-ocr-${OCR_HELPER_HASH}`);

describe("parseOcrOutput", () => {
  it("reads the helper's lines or its error, and rejects anything malformed", async () => {
    await named("reads the helper's lines", async () => {
      const out = JSON.stringify({ width: 10, height: 10, lines: [{ text: "Paste", confidence: 1, x0: 1, y0: 2, x1: 8, y1: 6 }] });
      expect(parseOcrOutput(out)).toEqual({ lines: [line("Paste", 1, 2, 8, 6)] });
    });
    await named("passes the helper's own error through, and rejects anything malformed", async () => {
      expect(parseOcrOutput('{"error":"cannot read image"}')).toEqual({ error: "cannot read image" });
      expect(parseOcrOutput("not json")).toBeNull();
      expect(parseOcrOutput('{"lines":[{"text":"x","confidence":1,"x0":"1","y0":0,"x1":1,"y1":1}]}')).toBeNull();
      // Never throws, even on a null entry.
      expect(parseOcrOutput('{"lines":[null]}')).toBeNull();
    });
  });
});

describe("readingOrder", () => {
  it("groups lines on one row left to right, rows top to bottom", () => {
    const ordered = readingOrder([line("List", 86, 278, 116, 294), line("Selector", 16, 148, 66, 158), line("Page", 27, 277, 67, 297), line("14", 283, 278, 337, 294)]);
    expect(ordered.map((l) => l.text)).toEqual(["Selector", "Page", "List", "14"]);
  });
});

describe("inkColor", () => {
  it("is the most common colour apart from the background inside the box, or null", async () => {
    await named("is the most common colour clearly apart from the box's background", async () => {
      const raster = createRaster(20, 10, () => [255, 255, 255]);
      fillBounds(raster, { x0: 2, y0: 2, x1: 9, y1: 6 }, [29, 29, 27]);
      expect(inkColor(raster, { x0: 0, y0: 0, x1: 19, y1: 9 })).toBe("#1d1d1b");
    });
    await named("is null when nothing stands apart from the background", async () => {
      const raster = createRaster(20, 10, () => [255, 255, 255]);
      fillBounds(raster, { x0: 2, y0: 2, x1: 9, y1: 6 }, [250, 250, 250]);
      expect(inkColor(raster, { x0: 0, y0: 0, x1: 19, y1: 9 })).toBeNull();
    });
    await named("clips a box that runs past the raster instead of reading the next row's pixels", async () => {
      const raster = createRaster(20, 4, () => [255, 255, 255]);
      fillBounds(raster, { x0: 0, y0: 0, x1: 5, y1: 3 }, [29, 29, 27]);
      // Unclipped, x 20..25 of row 0 would wrap onto row 1's dark x 0..5.
      expect(inkColor(raster, { x0: 14, y0: 0, x1: 25, y1: 9 })).toBeNull();
    });
  });
});

describe("readText", () => {
  const ocrJson = JSON.stringify({ width: 100, height: 50, lines: [{ text: "World", confidence: 1, x0: 50, y0: 5, x1: 90, y1: 15 }, { text: "Hello", confidence: 0.5, x0: 5, y0: 6, x1: 40, y1: 16 }] });

  it("compiles the helper once, then runs it and returns the lines in reading order", async () => {
    const { deps, calls } = fakeDeps((cmd, files) => {
      if (cmd[0] === SWIFTC_BIN) {
        files.add(cmd[cmd.indexOf("-o") + 1]!);
        return { exitCode: 0 };
      }
      return { exitCode: 0, stdout: ocrJson };
    });
    const first = await readText("/img.png", deps);
    const second = await readText("/img.png", deps);
    expect(first).toEqual({ ok: true, lines: [line("Hello", 5, 6, 40, 16, 0.5), line("World", 50, 5, 90, 15)] });
    expect(second).toEqual(first);
    expect(calls.filter((c) => c[0] === SWIFTC_BIN)).toHaveLength(1);
    expect(calls.filter((c) => c[0] === bin)).toEqual([[bin, "/img.png"], [bin, "/img.png"]]);
  });

  it("a failure says why, never that there is no text", async () => {
    await named("says plainly that it is macOS-only elsewhere, without running anything", async () => {
      const { deps, calls } = fakeDeps(() => ({ exitCode: 0 }));
      const r = await readText("/img.png", { ...deps, platform: "linux" });
      expect(r).toEqual({ ok: false, error: "Reading text needs macOS Vision; it is not available on linux." });
      expect(calls).toHaveLength(0);
    });
    await named("explains a missing Swift compiler", async () => {
      const { deps } = fakeDeps(() => ({ exitCode: -1, stderr: "Executable not found in $PATH" }));
      expect(await readText("/img.png", deps)).toEqual({ ok: false, error: OCR_SWIFTC_MISSING });
    });
    await named("reports a helper failure instead of claiming there is no text", async () => {
      const { deps, files } = fakeDeps(() => ({ exitCode: 1, stdout: '{"error":"cannot read image"}' }));
      files.add(bin);
      expect(await readText("/img.png", deps)).toEqual({ ok: false, error: "The text reader failed: cannot read image" });
    });
  });
});
