/**
 * Text in an image, for a reader that cannot see it: macOS Vision OCR
 * (VNRecognizeTextRequest, accurate level) through a tiny Swift helper,
 * compiled once with swiftc on first use and cached under
 * ~/.use-code-cli/bin by source hash, the same way as the window helper.
 * The first run therefore takes a second or two longer; later runs reuse
 * the binary. It only works on macOS (Vision and swiftc are macOS-only);
 * elsewhere the caller gets a plain "not available" reason, never an empty
 * result dressed up as "no text".
 *
 * What OCR returns is reported as is: no character is "fixed" by guessing.
 *
 * Every process is an injected dependency, so tests never compile or run OCR.
 */
import type { Bounds, Raster } from "./pixels";
import { defaultSwiftHelperDeps, ensureSwiftHelper, helperHash, type SwiftHelperDeps } from "./swift-helper";

/**
 * `see-ocr <image>` prints one JSON line: {"width","height","lines":[{text,
 * confidence, x0,y0,x1,y1}]} in image pixels (top-left origin, inclusive), or
 * {"error": "..."}. Languages: Traditional Chinese first, then English, with
 * automatic detection where macOS has it. The order matters: with English
 * first, Vision reads Chinese as Latin/Cyrillic junk (measured: "切換未啟用"
 * came back as "ЛÆ"), while Chinese first leaves English unchanged. No
 * language correction, so identifiers and selectors are not "corrected".
 */
export const SEE_OCR_SWIFT = `import Foundation
import Vision
import ImageIO

func emit(_ object: [String: Any]) {
  let data = try! JSONSerialization.data(withJSONObject: object)
  print(String(data: data, encoding: .utf8)!)
}

let args = CommandLine.arguments
guard args.count == 2 else { emit(["error": "usage: see-ocr <image>"]); exit(2) }
let url = URL(fileURLWithPath: args[1])
guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
  emit(["error": "cannot read image"]); exit(1)
}
let width = Double(image.width)
let height = Double(image.height)
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
request.recognitionLanguages = ["zh-Hant", "en-US"]
if #available(macOS 13.0, *) { request.automaticallyDetectsLanguage = true }
do {
  try VNImageRequestHandler(cgImage: image).perform([request])
} catch {
  emit(["error": "OCR failed: \\(error.localizedDescription)"]); exit(1)
}
var lines: [[String: Any]] = []
for observation in request.results ?? [] {
  guard let best = observation.topCandidates(1).first else { continue }
  let box = observation.boundingBox
  lines.append([
    "text": best.string,
    "confidence": Double(best.confidence),
    "x0": max(0, Int((box.minX * width).rounded(.down))),
    "y0": max(0, Int(((1 - box.maxY) * height).rounded(.down))),
    "x1": min(Int(width) - 1, Int((box.maxX * width).rounded(.up)) - 1),
    "y1": min(Int(height) - 1, Int(((1 - box.minY) * height).rounded(.up)) - 1),
  ])
}
emit(["width": Int(width), "height": Int(height), "lines": lines])
`;

export interface TextLine {
  text: string;
  /** Vision's confidence, 0..1. */
  confidence: number;
  /** Inclusive pixel box. */
  box: Bounds;
}

export interface OcrDeps extends SwiftHelperDeps {
  platform: string;
}

export const defaultOcrDeps: OcrDeps = { ...defaultSwiftHelperDeps, platform: process.platform };

/** Rebuilt whenever the Swift source changes. */
export const OCR_HELPER_HASH = helperHash([SEE_OCR_SWIFT]);

export const OCR_SWIFTC_MISSING =
  "Reading text needs the Swift compiler. Install the Xcode Command Line Tools (xcode-select --install), then try again.";

export type OcrResult = { ok: true; lines: TextLine[] } | { ok: false; error: string };

export const OCR_HELPER = {
  name: "see-ocr",
  sources: { "main.swift": SEE_OCR_SWIFT },
  swiftcMissing: OCR_SWIFTC_MISSING,
  buildFailed: "The text reader did not build",
};

/** The helper's JSON line as text lines, or null when it is not that. Never throws. */
export function parseOcrOutput(stdout: string): { lines: TextLine[] } | { error: string } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim().split("\n").pop() ?? "");
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.error === "string") return { error: obj.error };
  if (!Array.isArray(obj.lines)) return null;
  const lines: TextLine[] = [];
  for (const item of obj.lines) {
    if (!item || typeof item !== "object") return null;
    const l = item as Record<string, unknown>;
    const nums = [l.x0, l.y0, l.x1, l.y1, l.confidence];
    if (typeof l.text !== "string" || nums.some((n) => typeof n !== "number" || !Number.isFinite(n))) return null;
    lines.push({ text: l.text, confidence: l.confidence as number, box: { x0: l.x0 as number, y0: l.y0 as number, x1: l.x1 as number, y1: l.y1 as number } });
  }
  return { lines };
}

/**
 * Reading order: lines whose vertical centres fall inside one another's
 * height share a row, rows go top to bottom, and a row reads left to right.
 */
export function readingOrder(lines: TextLine[]): TextLine[] {
  const rows: TextLine[][] = [];
  for (const line of [...lines].sort((a, b) => a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0)) {
    const mid = (line.box.y0 + line.box.y1) / 2;
    const row = rows.find((r) => r.some((o) => mid >= o.box.y0 && mid <= o.box.y1));
    if (row) row.push(line);
    else rows.push([line]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.box.x0 - b.box.x0));
}

/** Every text line in the image file, in reading order. */
export async function readText(imagePath: string, deps: OcrDeps = defaultOcrDeps): Promise<OcrResult> {
  if (deps.platform !== "darwin") return { ok: false, error: `Reading text needs macOS Vision; it is not available on ${deps.platform}.` };
  const helper = await ensureSwiftHelper(OCR_HELPER, deps);
  if (!helper.ok) return { ok: false, error: helper.error };
  const r = await deps.run([helper.path, imagePath]);
  const parsed = parseOcrOutput(r.stdout);
  if (!parsed) return { ok: false, error: `The text reader gave no readable result: ${r.stderr.trim() || `exit ${r.exitCode}`}` };
  if ("error" in parsed) return { ok: false, error: `The text reader failed: ${parsed.error}` };
  return { ok: true, lines: readingOrder(parsed.lines) };
}

/** Squared RGB distance from which a pixel counts as ink rather than background. */
const INK_DISTANCE2 = 48 * 48;

/**
 * The text's colour inside its box: the box's most common colour is the
 * background, and the most common colour clearly apart from it is the ink.
 * Null when nothing in the box stands apart (no readable contrast).
 */
export function inkColor(raster: Raster, box: Bounds): string | null {
  const counts = new Map<number, number>();
  // Clipped: Vision's box comes from the image file, which may round past the raster's edge.
  const x0 = Math.max(0, box.x0);
  const y0 = Math.max(0, box.y0);
  const x1 = Math.min(raster.width - 1, box.x1);
  const y1 = Math.min(raster.height - 1, box.y1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const at = (y * raster.width + x) * 4;
      const key = (raster.data[at]! << 16) | (raster.data[at + 1]! << 8) | raster.data[at + 2]!;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  if (ranked.length === 0) return null;
  const bg = ranked[0]![0];
  const dist2 = (a: number, b: number) => ((a >> 16) - (b >> 16)) ** 2 + (((a >> 8) & 0xff) - ((b >> 8) & 0xff)) ** 2 + ((a & 0xff) - (b & 0xff)) ** 2;
  const ink = ranked.find(([key]) => dist2(key, bg) >= INK_DISTANCE2);
  return ink ? `#${ink[0].toString(16).padStart(6, "0")}` : null;
}
