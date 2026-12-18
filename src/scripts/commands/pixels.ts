import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import {
  asciiArt,
  boundsArray,
  calibrate,
  countDifferentPixels,
  decodeExact,
  decodeImageFile,
  dominantColors,
  encodeExact,
  luminanceMap,
  matchColor,
  parseColor,
  parseGrid,
  positiveControl,
  type Bounds,
  type DecodeResult,
  type Raster,
  type PaletteEntry,
} from "../../lib/pixels";
import { buildLayout, renderLayout, renderPicture, type LayoutText } from "../../lib/image-layout";
import { findShapes, type Shape } from "../../lib/image-shapes";
import { inkColor, readText, type OcrResult } from "../../lib/image-text";

const PixelsArgsSchema = z.object({
  target: z
    .string()
    .optional()
    .describe("Image to read: any PNG/JPG/GIF/… path sips can open, e.g. an uploads path printed by `see`"),
  color: z
    .string()
    .optional()
    .describe("Colour to locate, as r,g,b (0-255 each) or #rrggbb. Without it: the picture and the layout of shapes (and text with --ocr)"),
  tolerance: z.coerce
    .number()
    .int()
    .min(0)
    .max(255)
    .optional()
    .default(10)
    .describe("Per-channel tolerance when matching --color (default 10; 0 = exact)"),
  grid: z
    .string()
    .optional()
    .default("6x12")
    .describe("ASCII art cell size in pixels, WxH (default 6x12, the visual-verify doc's cell)"),
  width: z.coerce
    .number()
    .int()
    .min(1)
    .max(400)
    .optional()
    .describe("Width in characters of the picture (default: one character per 4 px of the image, at most 120)"),
  calibrate: z
    .boolean()
    .optional()
    .default(false)
    .describe("Calibrate first: write a known target, read it back through the same parser and detector, and fail loudly if it is not located exactly"),
  control: z
    .boolean()
    .optional()
    .default(false)
    .describe("Positive control: force a known overlap of the target colour and assert the detector reports it (run before trusting an empty result)"),
  ocr: z
    .boolean()
    .optional()
    .default(false)
    .describe("Also read the text (macOS Vision OCR) and write it into the picture. Off by default: OCR can misread look-alike characters and icons (e.g. 螢 as 蛋, ✓ as ♥), and its output must not pass for the image's real text"),
});

type PixelsArgs = z.input<typeof PixelsArgsSchema>;

export interface PixelsDeps {
  /** A path as a raster; undefined uses sips (macOS). */
  decode?: (path: string) => Promise<DecodeResult>;
  /** The self-check behind --calibrate; undefined runs the real one. */
  calibrate?: () => ReadReport;
  isJsonMode?: () => boolean;
  /** OCR of the image file; undefined runs the real macOS Vision helper. */
  readText?: (path: string) => Promise<OcrResult>;
  /** True when stdout can show ANSI colour; undefined checks it for real. */
  supportsColor?: () => boolean;
}

/**
 * Colour needs a terminal that is not dumb, not piped, and not opted out of
 * colour. NO_COLOR is honoured because the colour picture is escape
 * sequences, which a redirected log or an agent must not receive.
 */
function terminalSupportsColor(): boolean {
  if (!process.stdout?.isTTY) return false;
  const env = process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.TERM === "dumb") return false;
  return env.CLICOLOR !== "0" && env.CLICOLOR_FORCE !== "0";
}

/** One picture character per this many image pixels across, by default. */
const PICTURE_PX_PER_COL = 4;
const PICTURE_MAX_COLS = 120;

/** The layout lists at most this many shapes (largest first) so the report stays short. */
const MAX_LAYOUT_SHAPES = 40;

/**
 * The exact block on disk next to the image. `different` is the count of
 * pixels that differ after reading the saved file back and decoding it in
 * this run, so 0 is a measured fact; null means it was not verified.
 */
interface ExactFile {
  path: string;
  bytes: number;
  colors: number;
  different: number | null;
  /** Why the file could not be written or verified. */
  error: string | null;
}

/** `shot.png` -> `shot.pixt`, beside the image. */
const exactFilePath = (imagePath: string): string => imagePath.slice(0, imagePath.length - extname(imagePath).length) + ".pixt";

/**
 * Save the exact block beside the image, then read the saved file back and
 * compare it pixel for pixel, so the report never claims more than this run proved.
 */
function saveExact(imagePath: string, exact: string, raster: Raster): ExactFile {
  const path = exactFilePath(imagePath);
  const colors = Number(/colors=(\d+)/.exec(exact)?.[1] ?? 0);
  const text = `${exact}\n`;
  const bytes = Buffer.byteLength(text);
  try {
    writeFileSync(path, text);
  } catch (err) {
    return { path, bytes, colors, different: null, error: `not written: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const back = decodeExact(readFileSync(path, "utf8"));
    if (!back) return { path, bytes, colors, different: null, error: "written but the saved file does not decode" };
    return { path, bytes, colors, different: countDifferentPixels(raster, back), error: null };
  } catch (err) {
    return { path, bytes, colors, different: null, error: `written but not read back: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function exactFileLine(file: ExactFile): string {
  const size = `${(file.bytes / 1024).toFixed(1)} KB, ${file.colors} colours`;
  let check: string;
  if (file.error) check = `NOT verified (${file.error})`;
  else if (file.different === 0) check = "verified: read back from disk, 0 px differ";
  else if (file.different === null) check = "FAILED: read back from disk, the image size differs";
  else check = `FAILED: read back from disk, ${file.different} px differ`;
  return `every pixel (lossless): ${file.path} (${size}) ${check}`;
}

interface ReadReport {
  ok: boolean;
  expected: Bounds;
  read: Bounds | null;
  detail: string;
}

interface PixelsData {
  path: string;
  size: [number, number];
  color: [number, number, number] | null;
  tolerance: number;
  grid: string;
  bbox: [number, number, number, number] | null;
  matched: number;
  art: string | null;
  palette: PaletteEntry[];
  luminance: string;
  /**
   * The image drawn as text: OCR lines written where they sit, measured boxes
   * and lines in box-drawing characters, the rest shaded by brightness. Null
   * in --color mode.
   */
  picture: string | null;
  /**
   * Every pixel as lossless text (see encodeExact), for --json readers; null in
   * --color mode. Verified on every run: decoding it gives back the identical raster.
   */
  exact: string | null;
  /** Where the exact block was saved and whether that file was read back and matched; null in --color mode. */
  exactFile: ExactFile | null;
  /**
   * OCR, as read (never corrected): the lines in reading order with their
   * colour, or why there is no text. Null unless --ocr was given (and in --color mode).
   */
  text: { lines: LayoutText[] } | { error: string } | null;
  /** Shapes measured from the pixels, largest first; null in --color mode. */
  shapes: Shape[] | null;
  /** Shapes and text as an indented containment tree, one item per line; null in --color mode. */
  layout: string[] | null;
  /** Shapes left out of `layout` to keep it short. */
  layoutOmitted: number;
  calibration: ReadReport | null;
  control: ReadReport | null;
}

const DEFAULT_TOLERANCE = 10;

function fail(message: string) {
  return { success: false as const, message };
}

/** One readable file, or null with the reason. */
function checkFile(raw: string): { path: string } | { error: string } {
  const path = resolve(raw);
  try {
    const st = statSync(path);
    if (!st.isFile()) return { error: `"${raw}" is not a file.` };
    return { path };
  } catch {
    return { error: `No readable image file at "${raw}".` };
  }
}

function reportLine(label: string, report: ReadReport): string {
  const read = report.read ? `[${boundsArray(report.read)!.join(",")}]` : "none";
  const expected = `[${boundsArray(report.expected)!.join(",")}]`;
  return `${label.padEnd(12)}${report.ok ? "yes" : "NO"} — ${report.detail} (expected ${expected}, read ${read})`;
}

/** The human report; JSON mode gets `data` instead. */
function renderReport(data: PixelsData, colorPicture: string | null): string {
  const lines: string[] = [];
  if (data.color) {
    lines.push(`image       ${data.path}`);
    lines.push(`size        ${data.size[0]}x${data.size[1]} px`);
    lines.push("method      direct pixel read (sips -> uncompressed BMP, per-pixel RGB)");
    const hex = `#${data.color.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    const box = data.bbox ? `bbox [${data.bbox.join(",")}] (inclusive, 0-based), ${data.matched} px` : "no pixel matched";
    lines.push(`target      ${hex} ±${data.tolerance} -> ${box}`);
    if (data.art) {
      lines.push("art         (# = at least half a cell, + = some, space = none)");
      for (const line of data.art.split("\n")) lines.push(`            ${line}`);
    }
  } else {
    // The default report is the picture: one header line, the picture itself
    // (unindented, so its columns line up), and where every pixel is kept.
    // The measured details are in --json.
    // With OCR, the header says so on the first line, so no reader takes a
    // misread for the image's real text.
    const ocrNote = data.text && !("error" in data.text) ? "; text = OCR, may misread look-alike characters and icons" : "";
    lines.push(`${data.path} (${data.size[0]}x${data.size[1]} px${ocrNote})`);
    lines.push(colorPicture ?? data.picture ?? "");
    if (data.text && "error" in data.text) lines.push(`text not read: ${data.text.error}`);
  }
  if (data.exactFile) lines.push(exactFileLine(data.exactFile));
  if (data.calibration) lines.push(reportLine("calibration", data.calibration));
  if (data.control) lines.push(reportLine("positive", data.control));
  if (data.color && data.matched === 0 && !data.control) {
    lines.push("note        the target read is EMPTY; run with --control before trusting it (or --calibrate to trust the reader itself).");
  }
  return lines.join("\n");
}

async function pixels(args: PixelsArgs, deps?: PixelsDeps) {
  const raw = args.target?.trim();
  if (!raw) return fail("Image path required. Usage: use-code-cli pixels <image-path> [--color r,g,b] [--tolerance n] [--grid 6x12] [--json]");

  const color = args.color === undefined ? null : parseColor(args.color);
  if (args.color !== undefined && color === null) {
    return fail(`Invalid --color "${args.color}": use r,g,b (0-255 each) or #rrggbb.`);
  }
  const grid = parseGrid(args.grid);
  if (grid === null) return fail(`Invalid --grid "${args.grid}": use WxH in whole pixels, e.g. 6x12.`);
  // z.input leaves a coerce field as unknown; the CLI has already validated it.
  const tolerance = (args.tolerance as number | undefined) ?? DEFAULT_TOLERANCE;

  const file = checkFile(raw);
  if ("error" in file) return fail(file.error);

  const decode = deps?.decode ?? ((path: string) => decodeImageFile(path));
  let decoded: DecodeResult;
  try {
    decoded = await decode(file.path);
  } catch (err) {
    decoded = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!decoded.ok) return fail(decoded.error);
  const { raster } = decoded;

  const match = color ? matchColor(raster, color, tolerance) : null;
  const art = match?.bounds && color ? asciiArt(raster, color, tolerance, match.bounds, grid.cellWidth, grid.cellHeight) : null;

  const calibration = args.calibrate ? (deps?.calibrate ?? calibrate)() : null;
  if (calibration && !calibration.ok) {
    return fail(`Calibration FAILED: ${calibration.detail}. Do not trust this reader's output.`);
  }
  const control = args.control ? positiveControl(raster, color, tolerance) : null;
  if (control && !control.ok) {
    return fail(`Positive control FAILED: ${control.detail}. An empty result from this run would be meaningless.`);
  }

  // Lossless output is a claim, so prove it before printing: a text that does
  // not decode back to the same pixels must never be trusted as "exact".
  const exact = color ? null : encodeExact(raster);
  if (exact !== null) {
    const back = decodeExact(exact);
    const different = back ? countDifferentPixels(raster, back) : null;
    if (different !== 0) {
      return fail(`Exact encoding FAILED its round-trip (${different === null ? "undecodable" : `${different} px differ`}). Do not trust this reader's output.`);
    }
  }

  const exactFile = exact === null ? null : saveExact(file.path, exact, raster);

  // The text and the layout are what a reader who cannot see the image needs.
  let text: PixelsData["text"] = null;
  let shapes: Shape[] | null = null;
  let layout: string[] | null = null;
  let layoutOmitted = 0;
  let picture: string | null = null;
  let colorPicture: string | null = null;
  const width = args.width as number | undefined;
  if (!color) {
    // OCR only on request: its misreads look exactly like real text.
    let lines: LayoutText[] = [];
    if (args.ocr) {
      let ocr: OcrResult;
      try {
        ocr = await (deps?.readText ?? ((path: string) => readText(path)))(file.path);
      } catch (err) {
        ocr = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      lines = ocr.ok ? ocr.lines.map((l) => ({ ...l, ink: inkColor(raster, l.box) })) : [];
      text = ocr.ok ? { lines } : { error: ocr.error };
    }
    shapes = findShapes(raster);
    const tree = buildLayout(shapes, lines, MAX_LAYOUT_SHAPES);
    layout = renderLayout(tree);
    layoutOmitted = tree.omitted;
    const drawn = renderPicture(raster, tree, { cols: width ?? Math.min(PICTURE_MAX_COLS, Math.ceil(raster.width / PICTURE_PX_PER_COL)) });
    picture = drawn.plain;
    if ((deps?.supportsColor ?? terminalSupportsColor)()) colorPicture = drawn.color;
  }

  const data: PixelsData = {
    path: file.path,
    size: [raster.width, raster.height],
    color: color ? [color[0], color[1], color[2]] : null,
    tolerance,
    grid: `${grid.cellWidth}x${grid.cellHeight}`,
    bbox: boundsArray(match?.bounds ?? null),
    matched: match?.matched ?? 0,
    art,
    palette: dominantColors(raster),
    luminance: luminanceMap(raster, { cols: width }).art,
    picture,
    exact,
    exactFile,
    text,
    shapes,
    layout,
    layoutOmitted,
    calibration: calibration ? { ok: calibration.ok, expected: calibration.expected, read: calibration.read, detail: calibration.detail } : null,
    control: control ? { ok: control.ok, expected: control.expected, read: control.read, detail: control.detail } : null,
  };

  if ((deps?.isJsonMode ?? isJsonMode)()) return { success: true, message: undefined, data };
  console.log(renderReport(data, colorPicture));
  return { success: true, message: undefined, data };
}

export const pixelsCommand: CLICommand<PixelsDeps, PixelsArgs, any> = {
  name: "pixels",
  aliases: ["pix"],
  description:
    "Read the pixels of an image file (any PNG/JPG path, e.g. a `see` uploads path) as colour evidence: with --color, the exact bounding box and ASCII art of that colour; without it, for a reader that cannot see the image: a picture of the image as text (measured boxes drawn, backgrounds shaded), the layout (fills, boxes, outlines and lines with exact colours, pixel boxes and measured corner radii) in --json, the palette, and every pixel saved losslessly to a .pixt file beside the image, verified by reading it back. --ocr also reads the text (macOS Vision, via a small Swift helper compiled once on first use) and writes it into the picture; it is off by default because OCR can misread look-alike characters and icons. --calibrate proves the reader works on a known target and --control proves the detector finds a forced overlap, so an all-zero result is never trusted silently",
  inputSchema: PixelsArgsSchema,
  execute: (args) => pixels(args as PixelsArgs),
  create: (deps) => (args) => pixels(args as PixelsArgs, deps),
  positionalKeys: ["target"],
  usage: ["use-code-cli pixels <image-path> [--ocr] [--color r,g,b] [--tolerance n] [--grid 6x12] [--json] [--calibrate] [--control]"],
  examples: [
    "use-code-cli pixels /tmp/.use-code-cli/uploads/see-123.png",
    "use-code-cli pix shot.png --ocr",
    "use-code-cli pix shot.jpg --width 80",
    "use-code-cli pixels shot.png --color 255,0,0 --tolerance 20",
    "use-code-cli pixels shot.png --color '#0a84ff' --grid 4x8 --json",
    "use-code-cli pixels shot.png --color 255,0,0 --control",
    "use-code-cli pixels shot.png --calibrate",
  ],
};
