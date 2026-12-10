import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import { randomBytes } from "node:crypto";
import { constants, copyFileSync, openSync, readSync, closeSync, rmSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { MAX_UPLOAD_BYTES } from "../../config/constants";
import { ensureUploadsDir, uploadsDir } from "../../lib/uploads";

const SeeArgsSchema = z.object({
  full: z.boolean().optional().default(false).describe("Capture the full page instead of the viewport"),
  selector: z.string().optional().describe("CSS selector (or @ref) of one element to capture"),
  file: z.string().optional().describe("Attach an existing image instead of taking a screenshot"),
  quiet: z.boolean().optional().default(false).describe("Print only the [image: <path>] marker, without the verification prompt"),
  // `--no-prompt` sets this false (the CLI kit maps --no-<key> to key=false).
  prompt: z.boolean().optional().default(true).describe("Print the visual-verify prompt after the marker (--no-prompt = --quiet)"),
});

type SeeArgs = z.infer<typeof SeeArgsSchema>;
type SeeMode = "page" | "full" | "element" | "file";

/** Capture geometry use-cdp-cli reports for element captures (absent for pages). */
interface CaptureGeometry {
  rect?: { x: number; y: number; width: number; height: number };
  dpr?: number;
  pixels?: { width: number; height: number };
}

/** Outcome of one use-cdp-cli screenshot; `path` is the tool's temp file. */
export type ScreenshotResult = ({ success: true; path: string } & CaptureGeometry) | { success: false; error: string };

export interface SeeDeps {
  screenshot?: (options: { full: boolean; selector?: string }) => Promise<ScreenshotResult>;
  uploadsDir?: () => string;
  copyFile?: (from: string, to: string) => void;
  /** File size in bytes, or null when the path is not a readable file. */
  fileSize?: (path: string) => number | null;
  remove?: (path: string) => void;
  isJsonMode?: () => boolean;
}

/** Same set the upload-list route serves. */
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const CDP_BIN = "use-cdp-cli";
const RECOVERY = `Run \`${CDP_BIN} connect --auto\` (or install ${CDP_BIN}) and retry.`;
const MAX_MB = MAX_UPLOAD_BYTES / (1024 * 1024);
/** use-cdp-cli's miss wording; a bare /not found/ also matched "use-cdp-cli not found on PATH". */
const ELEMENT_NOT_FOUND = /element not found/i;
/**
 * use-cdp-cli found the element but could not capture it (zero size, hidden,
 * or a ref with no image). Reconnecting cannot fix these, so no RECOVERY hint.
 */
const ELEMENT_NOT_CAPTURABLE = /zero width or height|zero size|not rendered|display:\s*none|visibility:\s*hidden|hidden ancestor|produced no image for/i;

async function runCdpScreenshot(options: { full: boolean; selector?: string }): Promise<ScreenshotResult> {
  const cmd = [CDP_BIN, "screenshot", ...(options.selector ? [options.selector] : []), ...(options.full ? ["--full"] : []), "--json"];
  let stdout: string;
  let stderr: string;
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
  } catch {
    return { success: false, error: `${CDP_BIN} not found on PATH.` };
  }
  try {
    const parsed = JSON.parse(stdout) as { success?: boolean; error?: unknown; result?: { path?: unknown } & Record<string, unknown> };
    const result = parsed.result;
    if (parsed.success && typeof result?.path === "string") return { success: true, path: result.path, ...geometryOf(result) };
    const error = typeof parsed.error === "string" ? parsed.error : "screenshot returned no image path";
    return { success: false, error };
  } catch {
    return { success: false, error: (stderr || stdout).trim() || `${CDP_BIN} screenshot produced no JSON output` };
  }
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Only well-formed geometry passes through; anything else is left out, never guessed. */
function geometryOf(result: Record<string, unknown>): CaptureGeometry {
  const out: CaptureGeometry = {};
  const rect = result.rect as Record<string, unknown> | undefined;
  if (rect && isNum(rect.x) && isNum(rect.y) && isNum(rect.width) && isNum(rect.height)) {
    out.rect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }
  if (isNum(result.dpr)) out.dpr = result.dpr;
  const pixels = result.pixels as Record<string, unknown> | undefined;
  if (pixels && isNum(pixels.width) && isNum(pixels.height)) out.pixels = { width: pixels.width, height: pixels.height };
  return out;
}

/** POSIX single-quoting, so an echoed selector can be pasted back into a shell. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Step 2 of the prompt: the size invariant when the capture has one. */
function reconcileLine(mode: SeeMode, g: CaptureGeometry, selector?: string): string {
  const { rect, dpr, pixels } = g;
  if (rect && dpr !== undefined && pixels) {
    const w = Math.round(Math.round(rect.width) * dpr);
    const h = Math.round(Math.round(rect.height) * dpr);
    const verdict = w === pixels.width && h === pixels.height
      ? "MATCH."
      : "MISMATCH: the capture is void, re-capture instead of reasoning on it.";
    const target = selector ? ` (selector: ${JSON.stringify(selector)})` : "";
    return `This is an element capture${target}: rect ${rect.width}x${rect.height} at dpr ${dpr}, so the file must be ${w}x${h} px; it is ${pixels.width}x${pixels.height} -> ${verdict}`;
  }
  if (mode === "page" || mode === "full") {
    return "This is a page capture (no element rect), so there is no size invariant to reconcile; judge content and layout instead.";
  }
  return "This capture has no element rect, so there is no size invariant to reconcile; judge content and layout instead.";
}

/** Step 5: re-capture commands; names the selector actually used so the agent need not guess it. */
function recaptureLines(selector?: string): string[] {
  const component = selector
    ? `\`use-code-cli see --selector ${shellQuote(selector)}\` for this same component`
    : '`use-code-cli see --selector "<css>"` for one component';
  return [
    `5. RE-CAPTURE, DO NOT COMPROMISE. If the capture is wrong (element not rendered, zero size, size mismatch, clipped), fix the cause and capture again: ${component}, \`use-code-cli see --full\` for the whole page, \`use-code-cli see --file <path>\` to re-attach an existing image.`,
    `   - Need a selector? Run \`${CDP_BIN} snapshot\` and pick a stable CSS selector: [data-testid=...], #id, or a structural selector. A snapshot @ref (\`use-code-cli see --selector '@e5'\`) is fine for a quick content check, but @ref captures are content-only: no rect/dpr/pixels, so no size invariant. Re-capture with a CSS selector for measurable checks.`,
  ];
}

/** The visual-verify protocol printed after the marker (product-owned copy). */
function seePrompt(mode: SeeMode, g: CaptureGeometry, selector?: string): string {
  return [
    "How to look at this capture (visual-verify)",
    "",
    "You are looking at a real browser capture. Source code, unit tests, lint and a successful build do NOT settle what a user sees — only this image does.",
    "",
    "1. SEE IT. Open the image with an image-capable reader.",
    "   - SEEN: the picture came back -> visual verdicts are allowed.",
    '   - NOT-SEEN: only an "[Image: ...]" marker came back -> do not stop and do not guess. Decode the PNG and read pixels instead (base64 -> canvas -> colour threshold -> ASCII grid), and say in your report which basis you used.',
    `2. RECONCILE. ${reconcileLine(mode, g, selector)}`,
    "3. JUDGE AT REAL SIZE. Measure the feature at the smallest CSS px the product actually renders it (commonly 24-48px), never at the zoomed image size. A sub-pixel feature reads as a contrast drop, not as \"invisible\" or \"visible\".",
    "4. STATE A VERDICT against a threshold you name: pass / marginal / fail, or BLOCKED with the reason (e.g. text under ~16px, subtle style harmony). An invented PASS is worse than an honest BLOCKED.",
    ...recaptureLines(selector),
  ].join("\n");
}

function defaultFileSize(path: string): number | null {
  try {
    const st = statSync(path);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

/** PNG width/height from the IHDR chunk; other formats are left unmeasured. */
function pngSize(path: string): { width: number; height: number } | undefined {
  const header = Buffer.alloc(24);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    if (readSync(fd, header, 0, 24, 0) < 24) return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const PNG_SIGNATURE = "89504e470d0a1a0a";
  if (header.subarray(0, 8).toString("hex") !== PNG_SIGNATURE || header.toString("ascii", 12, 16) !== "IHDR") return undefined;
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

/** Collision-free upload name; never derived from user input beyond the extension. */
function uniqueName(ext: string): string {
  return `see-${Date.now()}-${randomBytes(6).toString("hex")}${ext}`;
}

function fail(message: string) {
  return { success: false, message };
}

async function see(args: SeeArgs, deps?: SeeDeps) {
  const fileSize = deps?.fileSize ?? defaultFileSize;
  const copyFile = deps?.copyFile ?? ((from: string, to: string) => copyFileSync(from, to, constants.COPYFILE_EXCL));
  const remove = deps?.remove ?? ((path: string) => rmSync(path, { force: true }));

  // In-process callers (create/aiTool) can skip the schema defaults.
  const full = args.full === true;
  if (args.file !== undefined && (full || args.selector !== undefined)) {
    return fail("--file attaches an existing image; it cannot be combined with --full or --selector.");
  }
  const selector = args.selector?.trim();
  if (args.selector !== undefined && !selector) return fail("--selector needs a CSS selector.");
  // A leading dash would be parsed by use-cdp-cli as an option, not a selector.
  if (selector?.startsWith("-")) return fail(`Invalid selector "${selector}": it must not start with "-".`);

  let mode: SeeMode;
  let source: string;
  let geometry: CaptureGeometry = {};
  if (args.file !== undefined) {
    mode = "file";
    source = resolve(args.file);
    if (!IMAGE_EXTS.has(extname(source).toLowerCase())) {
      return fail(`--file must be an image (${[...IMAGE_EXTS].join(", ")}).`);
    }
    if (fileSize(source) === null) return fail(`--file: no readable file at "${args.file}".`);
  } else {
    if (selector) mode = "element";
    else mode = full ? "full" : "page";
    let shot: ScreenshotResult;
    try {
      shot = await (deps?.screenshot ?? runCdpScreenshot)({ full, selector });
    } catch (err) {
      shot = { success: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!shot.success) {
      if (selector && ELEMENT_NOT_FOUND.test(shot.error)) return fail(`No element matches selector "${selector}".`);
      if (selector && ELEMENT_NOT_CAPTURABLE.test(shot.error)) {
        return fail(`Cannot capture "${selector}": ${shot.error} Make sure it is rendered with a non-zero size, pick another selector, or capture the page with --full.`);
      }
      return fail(`Screenshot failed: ${shot.error} ${RECOVERY}`);
    }
    source = shot.path;
    geometry = geometryOf({ ...shot });
  }

  const bytes = fileSize(source);
  if (bytes === null) return fail("Screenshot file is missing or unreadable.");
  if (bytes > MAX_UPLOAD_BYTES) {
    const hint = mode === "file" ? "" : " Use --selector to capture one element, or a smaller viewport.";
    return fail(`Image is ${(bytes / (1024 * 1024)).toFixed(1)} MB; the limit is ${MAX_MB} MB.${hint}`);
  }

  let dir: string;
  try {
    dir = ensureUploadsDir((deps?.uploadsDir ?? uploadsDir)());
  } catch (err) {
    return fail(`Cannot use the uploads directory: ${err instanceof Error ? err.message : String(err)}`);
  }
  const name = uniqueName(mode === "file" ? extname(source).toLowerCase() : ".png");
  const path = join(dir, name);
  try {
    copyFile(source, path);
  } catch (err) {
    // EEXIST means the name belongs to another file: never delete that one.
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      try { remove(path); } catch { /* nothing was written */ }
    }
    return fail(`Cannot copy the image into uploads: ${err instanceof Error ? err.message : String(err)}`);
  }

  const marker = `[image: ${path}]`;
  const size = name.endsWith(".png") ? pngSize(path) : undefined;
  const prompt = seePrompt(mode, geometry, selector);
  // `selector` is present only when one was used; page/full/file captures omit it.
  const data = { path, url: `/my/api/upload-list/${name}`, marker, mode, bytes, ...(selector ? { selector } : {}), ...size, ...geometry, prompt };
  if ((deps?.isJsonMode ?? isJsonMode)()) return { success: true, message: marker, data };
  // Line 1 is always the bare marker (pipe-safe); the prompt follows a blank line.
  const quiet = args.quiet === true || args.prompt === false;
  console.log(quiet ? marker : `${marker}\n\n${prompt}`);
  return { success: true, message: "", data };
}

export const seeCommand: CLICommand<SeeDeps, SeeArgs, any> = {
  name: "see",
  description: "Take a screenshot of the connected browser (via use-cdp-cli) or attach an image file, saved to uploads and printed as an [image: <path>] marker followed by a visual-verify prompt (--quiet for the marker alone)",
  inputSchema: SeeArgsSchema,
  execute: (args) => see(args as SeeArgs),
  create: (deps) => (args) => see(args as SeeArgs, deps),
  examples: [
    "use-code-cli see",
    "use-code-cli see --full",
    "use-code-cli see --selector '#app header'",
    "use-code-cli see --file ./mockup.png",
    "use-code-cli see --quiet",
  ],
};
