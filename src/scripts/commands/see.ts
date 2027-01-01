import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import { randomBytes } from "node:crypto";
import { constants, copyFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { MAX_UPLOAD_BYTES } from "../../config/constants";
import { reconcileCapture } from "../../lib/capture-size";
import { CDP_BIN, runCdpCli } from "../../lib/cdp-cli";
import { captureDesktop, captureTarget, desktopCaptureSupported, displayOrigin, MAIN_DISPLAY, parseDisplay, parseRegion, shrinkImage, type Point, type Region } from "../../lib/desktop-capture";
import { imageSize } from "../../lib/image-size";
import { DAEMON_RECOVERING_NOTE, defaultCdpRunner, focusedTabUrl, isCdpTimeoutText, isDaemonRecoveringText, isShadowSelector, listTabs, resolveShadow, selectTab, type TabRow } from "../../lib/see-pick";
import { shellQuote } from "../../lib/shell-quote";
import { ensureUploadsDir, IMAGE_EXTS, uploadsDir } from "../../lib/uploads";
import { resolvePath } from "../../lib/state-paths";

const SeeArgsSchema = z.object({
  target: z.string().optional().describe("CSS selector (or @ref) of one element to capture; same as --selector"),
  full: z.boolean().optional().default(false).describe("Capture the full page instead of the viewport"),
  selector: z.string().optional().describe("CSS selector (or @ref) of one element to capture"),
  file: z.string().optional().describe("Attach an existing image instead of taking a screenshot"),
  desktop: z.boolean().optional().default(false).describe(
    "Capture the macOS desktop (screencapture) instead of the browser. PRIVACY: everything on screen is saved to uploads, every window and notification included. Needs Screen Recording permission for this terminal (System Settings > Privacy & Security > Screen Recording); macOS only",
  ),
  region: z.string().optional().describe("Capture only the screen rectangle x,y,w,h in points, e.g. 0,0,800,600 (implies --desktop); relative to the captured display (the main one unless --display)"),
  display: z.string().optional().describe("Which display to capture (1 = main, the default; 2 = secondary, …; screencapture -D) (implies --desktop)"),
  tab: z.string().optional().describe("Switch to browser tab N (1, 2, … as `use-cdp-cli tab` lists them) before capturing; the SelectorPicker's tab chip writes it into the command it appends"),
  quiet: z.boolean().optional().default(false).describe("Print only the [image: <path>] marker, without the verification prompt"),
  pageUrl: z.boolean().optional().default(true).describe("Look up the captured page's URL for the result (--no-page-url skips that browser call; the picker already knows it)"),
  pixels: z.boolean().optional().default(false).describe("Also print the image as text (the `pixels` command): boxes, lines, colours, so the capture can be read without seeing it"),
  // REASON: The CLI kit maps --no-<key> to key=false, which overrides the default true.
  prompt: z.boolean().optional().default(true).describe("Print the visual-verify prompt after the marker (--no-prompt = --quiet)"),
});

// INFO: In-process callers (create/aiTool) can skip the schema defaults.
// INFO: `json: true` is the aiTool.execute caller's JSON mode; the CLI's --json sets it globally.
type SeeArgs = z.input<typeof SeeArgsSchema> & { json?: boolean };
type SeeMode = "page" | "full" | "element" | "file" | "desktop";

/** INFO: Capture geometry use-cdp-cli reports for element captures (absent for pages). */
interface CaptureGeometry {
  rect?: { x: number; y: number; width: number; height: number };
  dpr?: number;
  pixels?: { width: number; height: number };
  /** INFO: The tool's own words when the picture lacks a part of the page or element. */
  warning?: string;
}

/** INFO: Outcome of one use-cdp-cli screenshot; `path` is the tool's temp file. */
export type ScreenshotResult = ({ success: true; path: string } & CaptureGeometry) | { success: false; error: string };

/** INFO: What to capture; `jpegQuality` asks for a JPEG instead of the default PNG. */
interface ScreenshotOptions {
  full: boolean;
  selector?: string;
  jpegQuality?: number;
}

export interface SeeDeps {
  screenshot?: (options: ScreenshotOptions) => Promise<ScreenshotResult>;
  /** INFO: The focused page's URL, or null when the browser cannot report one. */
  pageUrl?: () => Promise<string | null>;
  uploadsDir?: () => string;
  copyFile?: (from: string, to: string) => void;
  /** INFO: File size in bytes, or null when the path is not a readable file. */
  fileSize?: (path: string) => number | null;
  remove?: (path: string) => void;
  isJsonMode?: () => boolean;
  /** REASON: A `>>>` path is resolved before capture so a closed root or missing host fails honestly instead of capturing the host. */
  resolveShadow?: (selector: string) => Promise<{ success: true; data: { count: number; tag: string } } | { success: false; error: string; code: string }>;
  /** INFO: Desktop PNG into `path`, covering one `display` or a GLOBAL `region`. */
  desktopCapture?: (path: string, region?: Region, display?: number) => Promise<ScreenshotResult>;
  /** INFO: Global origin of display N, or null when unknown; --region on that display is then refused. */
  displayOrigin?: (display: number) => Promise<Point | null>;
  /** INFO: Re-encodes a desktop PNG as JPEG into `dest` for the over-limit fallback. */
  desktopJpeg?: (src: string, dest: string, quality: number) => Promise<ScreenshotResult>;
  /** INFO: Returns process.platform; desktop capture is macOS only. */
  platform?: () => string;
  /** INFO: For --tab N, returns the fresh tab list so a closed tab is refused with the real indexes. */
  listTabs?: () => Promise<{ success: true; value: TabRow[] } | { success: false; error: string; code: string }>;
  /** INFO: For --pixels, renders an image as text; defaults to the real `pixels` command. */
  printPixels?: (path: string) => Promise<{ success: boolean; message?: string }>;
  /** INFO: For --tab N, makes Chrome show tab N, moving the user's real browser focus. */
  selectTab?: (index: number) => Promise<{ success: true } | { success: false; error: string; code: string }>;
}

const RECOVERY = `Run \`${CDP_BIN} connect\` (or install ${CDP_BIN}) and retry.`;
const MAX_MB = MAX_UPLOAD_BYTES / (1024 * 1024);
/**
 * REASON: Over-limit PNGs are re-captured as JPEG, best quality first. Measured at dpr 2:
 * image-heavy pages shrink ~9x at quality 80; text pages only shrink at 60 (~25%).
 */
const JPEG_FALLBACK_QUALITIES = [80, 60];
/** REASON: A bare /not found/ also matched "use-cdp-cli not found on PATH", so only the element-specific wording is matched. */
const ELEMENT_NOT_FOUND = /element not found/i;
/**
 * REASON: Reconnecting cannot fix a capture failure of an existing element, so no
 * RECOVERY hint is shown; each keeps its own code so a UI can tell a
 * zero-size element from a hidden one.
 */
const NOT_CAPTURABLE: ReadonlyArray<[RegExp, SeeErrorCode]> = [
  [/zero width or height|zero size/i, "zero-size"],
  [/not rendered|display:\s*none|visibility:\s*hidden|hidden ancestor/i, "not-rendered"],
  [/produced no image for/i, "no-image"],
];

/**
 * INFO: Why a `see` call failed, next to the human message. The message text is
 * the contract for the CLI; the code lets the web picker pick its state.
 */
type SeeErrorCode =
  | "invalid-args"
  | "not-found"
  | "zero-size"
  | "not-rendered"
  | "no-image"
  | "unreachable"
  | "timeout"
  | "too-large"
  | "file-error"
  | "unsupported";

async function runCdpScreenshot(options: ScreenshotOptions): Promise<ScreenshotResult> {
  const args = ["screenshot", ...(options.selector ? [options.selector] : []), ...(options.full ? ["--full"] : [])];
  if (options.jpegQuality !== undefined) args.push("--screenshot-format", "jpeg", "--screenshot-quality", String(options.jpegQuality));
  let stdout: string;
  let stderr: string;
  try {
    ({ stdout, stderr } = await runCdpCli(args));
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

/** REASON: Only well-formed geometry passes through, so a malformed field is omitted rather than guessed. */
function geometryOf(result: Record<string, unknown>): CaptureGeometry {
  const out: CaptureGeometry = {};
  const rect = result.rect as Record<string, unknown> | undefined;
  if (rect && isNum(rect.x) && isNum(rect.y) && isNum(rect.width) && isNum(rect.height)) {
    out.rect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }
  if (isNum(result.dpr)) out.dpr = result.dpr;
  const pixels = result.pixels as Record<string, unknown> | undefined;
  if (pixels && isNum(pixels.width) && isNum(pixels.height)) out.pixels = { width: pixels.width, height: pixels.height };
  if (typeof result.warning === "string" && result.warning) out.warning = result.warning;
  return out;
}

/** INFO: Step 2 of the prompt: the size invariant when the capture has one. */
function reconcileLine(mode: SeeMode, g: CaptureGeometry, selector?: string): string {
  const { rect, dpr, pixels } = g;
  if (rect && dpr !== undefined && pixels) {
    const { expected: { w, h }, isMatch } = reconcileCapture(rect, dpr, pixels);
    const verdict = isMatch
      ? "MATCH."
      : "MISMATCH: the capture is void, re-capture instead of reasoning on it.";
    const target = selector ? ` (selector: ${JSON.stringify(selector)})` : "";
    return `This is an element capture${target}: rect ${rect.width}x${rect.height} at dpr ${dpr}, so the file must be ${w}x${h} px; it is ${pixels.width}x${pixels.height} -> ${verdict}`;
  }
  if (mode === "desktop") {
    return "This is a desktop capture (screencapture, device pixels: 2x the points on a Retina display), so there is no size invariant to reconcile; judge content and layout instead.";
  }
  if (mode === "page" || mode === "full") {
    return "This is a page capture (no element rect), so there is no size invariant to reconcile; judge content and layout instead.";
  }
  return "This capture has no element rect, so there is no size invariant to reconcile; judge content and layout instead.";
}

/** REASON: Step 5 names the selector actually used so the agent does not have to guess it. */
function recaptureLines(selector?: string): string[] {
  const component = selector
    ? `\`use-code-cli see ${shellQuote(selector)}\` for this same component`
    : '`use-code-cli see "<css>"` for one component';
  return [
    `5. RE-CAPTURE, DO NOT COMPROMISE. If the capture is wrong (element not rendered, zero size, size mismatch, clipped), fix the cause and capture again: ${component}, \`use-code-cli see --full\` for the whole page, \`use-code-cli see --desktop --region x,y,w,h\` for part of the screen, \`use-code-cli see --file <path>\` to re-attach an existing image.`,
    `   - Need a selector? Run \`${CDP_BIN} snapshot\` and pick a stable CSS selector: [data-testid=...], #id, or a structural selector. A snapshot @ref (\`use-code-cli see '@e5'\`) is fine for a quick content check, but @ref captures are content-only: no rect/dpr/pixels, so no size invariant. Re-capture with a CSS selector for measurable checks.`,
  ];
}

/**
 * REASON: The reader may have no browser, so macOS `sips` converts the PNG or JPEG to an uncompressed BMP that any
 * short script can parse. The prompt names the method and not a skill file path, because the agent may lack that skill.
 */
const NOT_SEEN_LINES = [
  '   - NOT-SEEN: only an "[Image: ...]" marker came back -> do not stop and do not guess.',
  "     Read the pixels with Bash instead (visual-verify: use-bash-see-image):",
  "       sips -s format bmp <image> --out /tmp/see.bmp",
  "     then a short script reads /tmp/see.bmp (24-bit BMP: pixel offset u32@10,",
  "     width i32@18, height i32@22 (negative = top-down), stride = ceil(w*3/4)*4)",
  "     and prints an ASCII luma grid, or a binary '#' grid per crop for text.",
  "     Calibrate on a known element first, and state the basis (pixel read + DOM",
  "     geometry) in your report.",
  "     For text, macOS OCR (macos-vision-ocr) is faster than a grid.",
];

/** INFO: The visual-verify protocol printed after the marker (product-owned copy). */
function seePrompt(mode: SeeMode, g: CaptureGeometry, selector?: string, jpegQuality?: number): string {
  const jpegNote = jpegQuality === undefined
    ? []
    : [`   - This capture is a JPEG (quality ${jpegQuality}) because the PNG was over the ${MAX_MB} MB limit. JPEG blurs 1px lines and shifts subtle colours: for pixel-exact or contrast checks, capture a smaller ${mode === "desktop" ? "--region" : "element"}.`];
  return [
    "How to look at this capture (visual-verify)",
    "",
    `You are looking at a real ${mode === "desktop" ? "desktop" : "browser"} capture. Source code, unit tests, lint and a successful build do NOT settle what a user sees — only this image does.`,
    "",
    "1. SEE IT. Open the image with an image-capable reader.",
    "   - SEEN: the picture came back -> visual verdicts are allowed.",
    ...NOT_SEEN_LINES,
    `2. RECONCILE. ${reconcileLine(mode, g, selector)}`,
    "3. JUDGE AT REAL SIZE. Measure the feature at the smallest CSS px the product actually renders it (commonly 24-48px), never at the zoomed image size. A sub-pixel feature reads as a contrast drop, not as \"invisible\" or \"visible\".",
    ...jpegNote,
    ...(g.warning ? [`   - ${g.warning}`] : []),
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

/** REASON: The name is random so uploads never collide and never contain user input beyond the extension. */
function uniqueName(ext: string): string {
  return `see-${Date.now()}-${randomBytes(6).toString("hex")}${ext}`;
}

/** INFO: Runs one use-cdp-cli capture; a throwing runner becomes a failed result. */
async function takeScreenshot(deps: SeeDeps | undefined, options: ScreenshotOptions): Promise<ScreenshotResult> {
  try {
    return await (deps?.screenshot ?? runCdpScreenshot)(options);
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** INFO: What to try next when even the JPEG fallback is over the limit. */
function tooLargeHint(mode: SeeMode): string {
  switch (mode) {
    case "file":
      return "";
    case "element":
      return " Capture a smaller element inside it.";
    case "full":
      return " Use --selector to capture one element, or drop --full to capture the viewport.";
    case "page":
      return " Use --selector to capture one element, or a smaller viewport.";
    case "desktop":
      return " Use --region to capture a smaller part of the screen.";
  }
}

function fail(message: string, code: SeeErrorCode) {
  return { success: false, message, code };
}

const defaultRemove = (path: string) => rmSync(path, { force: true });

/** INFO: Runs one desktop step; a throwing dep becomes a failed result. */
async function desktopStep(step: () => Promise<ScreenshotResult>): Promise<ScreenshotResult> {
  try {
    return await step();
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * REASON: `pixels <image>` goes through aiTool.execute and is imported at call time:
 * scripts/index reaches the registry, which imports this command, so a top-level
 * import would be a cycle.
 */
async function renderPixels(imagePath: string): Promise<{ success: boolean; message?: string }> {
  const { aiTool } = await import("../index");
  return (await aiTool.execute({ command: "pixels", target: imagePath })) as { success: boolean; message?: string };
}

async function see(args: SeeArgs, deps?: SeeDeps) {
  // INFO: Desktop temp files are ours to delete; use-cdp-cli owns its own and the uploads copy stays.
  const temps: string[] = [];
  try {
    return await seeOnce(args, deps, temps);
  } finally {
    const remove = deps?.remove ?? defaultRemove;
    for (const temp of temps) {
      try { remove(temp); } catch { /* REASON: A temp file that cannot be removed must not replace the capture's own result. */ }
    }
  }
}

async function seeOnce(args: SeeArgs, deps: SeeDeps | undefined, temps: string[]) {
  const fileSize = deps?.fileSize ?? defaultFileSize;
  const copyFile = deps?.copyFile ?? ((from: string, to: string) => copyFileSync(from, to, constants.COPYFILE_EXCL));
  const remove = deps?.remove ?? defaultRemove;

  const full = args.full === true;
  if (args.target !== undefined && args.selector !== undefined) {
    return fail("Use either a positional selector or --selector, not both.", "invalid-args");
  }
  const rawSelector = args.target ?? args.selector;
  const desktop = args.desktop === true || args.region !== undefined || args.display !== undefined;
  if (desktop && (args.file !== undefined || full || rawSelector !== undefined)) {
    return fail("--desktop/--region/--display capture the screen; they cannot be combined with --file, --full or a selector.", "invalid-args");
  }
  let display = MAIN_DISPLAY;
  if (args.display !== undefined) {
    const parsed = parseDisplay(args.display);
    if (parsed === null) return fail(`Invalid --display "${args.display}": use a positive whole number (1 is the main display).`, "invalid-args");
    display = parsed;
  }
  let region: Region | undefined;
  if (args.region !== undefined) {
    region = parseRegion(args.region) ?? undefined;
    if (!region) return fail(`Invalid --region "${args.region}": use x,y,w,h in whole points with a non-zero size, e.g. 0,0,800,600.`, "invalid-args");
  }
  if (args.file !== undefined && (full || rawSelector !== undefined)) {
    return fail("--file attaches an existing image; it cannot be combined with --full or a selector.", "invalid-args");
  }
  // REASON: --tab switches the browser before capturing, so it is meaningless for
  // an attached file or desktop capture; the pair is refused, not ignored.
  let tabIndex: number | undefined;
  if (args.tab !== undefined) {
    if (args.file !== undefined) return fail("--tab switches the browser; it cannot be combined with --file.", "invalid-args");
    if (desktop) return fail("--tab switches the browser; it cannot be combined with --desktop/--region/--display.", "invalid-args");
    // REASON: Digits only, because Number("") is 0 and Number("1e3") is 1000, neither of which is a tab the user named.
    const text = args.tab.trim();
    if (!/^\d+$/.test(text) || Number(text) < 1) return fail(`Invalid --tab "${args.tab}": use the tab number \`${CDP_BIN} tab\` lists (1, 2, …).`, "invalid-args");
    tabIndex = Number(text);
  }
  const selector = rawSelector?.trim();
  if (rawSelector !== undefined && !selector) return fail("The selector is empty; pass a CSS selector or @ref.", "invalid-args");
  // REASON: A leading dash would be parsed by use-cdp-cli as an option, not a selector.
  if (selector?.startsWith("-")) return fail(`Invalid selector "${selector}": it must not start with "-".`, "invalid-args");
  // REASON: use-cdp-cli lets --full win and drops the selector silently, which would
  // return a whole-page image labelled as the element.
  if (selector && full) {
    return fail("--full captures the whole page and would ignore the selector. An element capture already includes the parts outside the viewport: drop --full.", "invalid-args");
  }

  let mode: SeeMode;
  let source: string;
  let geometry: CaptureGeometry = {};
  if (args.file !== undefined) {
    mode = "file";
    source = resolvePath(args.file);
    if (!IMAGE_EXTS.has(extname(source).toLowerCase())) {
      return fail(`--file must be an image (${[...IMAGE_EXTS].join(", ")}).`, "invalid-args");
    }
    if (fileSize(source) === null) return fail(`--file: no readable file at "${args.file}".`, "file-error");
  } else if (desktop) {
    mode = "desktop";
    const platform = (deps?.platform ?? (() => process.platform))();
    if (!desktopCaptureSupported(platform)) return fail(`--desktop needs macOS screencapture; it is not available on ${platform}.`, "unsupported");
    const png = join(tmpdir(), uniqueName(".png"));
    temps.push(png);
    const origin = display !== MAIN_DISPLAY && region ? await (deps?.displayOrigin ?? ((n: number) => displayOrigin(n)))(display).catch(() => null) : null;
    const target = captureTarget(region, display, origin);
    if (!target.success) return fail(target.error, "invalid-args");
    const capture = deps?.desktopCapture ?? ((path: string, r?: Region, d?: number) => captureDesktop(path, r, undefined, d));
    const shot = await desktopStep(() => capture(png, target.region, target.display));
    if (!shot.success) return fail(`Desktop capture failed: ${shot.error}`, "unreachable");
    source = shot.path;
  } else {
    if (selector) mode = "element";
    else mode = full ? "full" : "page";
    // REASON: --tab N switches first, then captures whatever is focused. The list is
    // re-read so a closed tab is an honest error naming the open ones, and the
    // switch's nested error (outer success, inner "No page found") is never trusted.
    if (tabIndex !== undefined) {
      const tabs = await (deps?.listTabs ?? (() => listTabs(defaultCdpRunner)))();
      if (!tabs.success) return fail(`Cannot list browser tabs: ${tabs.error}`, "unreachable");
      if (!tabs.value.some((t) => t.index === tabIndex)) {
        const open = tabs.value.map((t) => t.index).join(", ") || "none";
        return fail(`No browser tab ${tabIndex}. Open tabs: ${open}.`, "not-found");
      }
      const switched = await (deps?.selectTab ?? ((index: number) => selectTab(defaultCdpRunner, index)))(tabIndex);
      if (!switched.success) return fail(`Cannot switch to browser tab ${tabIndex}: ${switched.error}`, "unreachable");
    }
    // REASON: A >>> path is pre-resolved so a closed root or missing host fails
    // honestly before any capture, and the host itself is never captured.
    // INFO: The capture below is not measurable until use-cdp-cli learns >>> itself.
    if (selector && isShadowSelector(selector)) {
      const resolve = deps?.resolveShadow ?? ((s: string) => resolveShadow(defaultCdpRunner, s));
      const resolved = await resolve(selector);
      if (!resolved.success) return fail(resolved.error, resolved.code === "unreachable" ? "unreachable" : resolved.code === "not-found" ? "not-found" : "invalid-args");
    }
    const shot = await takeScreenshot(deps, { full, selector });
    if (!shot.success) {
      if (selector && ELEMENT_NOT_FOUND.test(shot.error)) return fail(`No element matches selector "${selector}".`, "not-found");
      const notCapturable = selector ? NOT_CAPTURABLE.find(([pattern]) => pattern.test(shot.error)) : undefined;
      if (notCapturable) {
        return fail(`Cannot capture "${selector}": ${shot.error} Make sure it is rendered with a non-zero size, pick another selector, or capture the page with --full.`, notCapturable[1]);
      }
      // REASON: A timed-out screenshot is not a lost connection, so it gets its own
      // code and no "connect" advice, and is never reconnected or retried.
      if (isCdpTimeoutText(shot.error)) {
        const recovering = isDaemonRecoveringText(shot.error) ? ` ${DAEMON_RECOVERING_NOTE}` : "";
        return fail(`The browser didn't respond in time: ${shot.error}${recovering}`, "timeout");
      }
      return fail(`Screenshot failed: ${shot.error} ${RECOVERY}`, "unreachable");
    }
    source = shot.path;
    geometry = geometryOf({ ...shot });
  }

  let bytes = fileSize(source);
  if (bytes === null) return fail("Screenshot file is missing or unreadable.", "file-error");
  let jpegQuality: number | undefined;
  if (mode !== "file") {
    const original = source;
    const toJpeg = deps?.desktopJpeg ?? ((src: string, dest: string, quality: number) => shrinkImage(src, dest, { format: "jpeg", quality }));
    const desktopRetry = (quality: number) => {
      const dest = join(tmpdir(), uniqueName(".jpeg"));
      temps.push(dest);
      return desktopStep(() => toJpeg(original, dest, quality));
    };
    for (const quality of JPEG_FALLBACK_QUALITIES) {
      if (bytes <= MAX_UPLOAD_BYTES) break;
      // INFO: A desktop PNG is re-encoded from the one capture; the browser is re-captured as JPEG.
      const retry = mode === "desktop"
        ? await desktopRetry(quality)
        : await takeScreenshot(deps, { full, selector, jpegQuality: quality });
      // INFO: A failed retry leaves the size verdict standing.
      const retryBytes = retry.success ? fileSize(retry.path) : null;
      if (!retry.success || retryBytes === null) break;
      source = retry.path;
      bytes = retryBytes;
      geometry = geometryOf({ ...retry });
      jpegQuality = quality;
    }
  }
  if (bytes > MAX_UPLOAD_BYTES) {
    // REASON: Rounding up keeps an over-limit size from reading as "10.0 MB" beside "the limit is 10 MB".
    const mb = (Math.ceil((bytes * 10) / (1024 * 1024)) / 10).toFixed(1);
    const format = jpegQuality === undefined ? "" : ` even as JPEG (quality ${jpegQuality})`;
    return fail(`Image is ${mb} MB${format}; the limit is ${MAX_MB} MB.${tooLargeHint(mode)}`, "too-large");
  }

  let dir: string;
  try {
    dir = ensureUploadsDir((deps?.uploadsDir ?? uploadsDir)());
  } catch (err) {
    return fail(`Cannot use the uploads directory: ${err instanceof Error ? err.message : String(err)}`, "file-error");
  }
  // INFO: use-cdp-cli names its file after the format it wrote (.png, or .jpeg/.jpg for the fallback).
  const name = uniqueName(extname(source).toLowerCase());
  const path = join(dir, name);
  try {
    copyFile(source, path);
  } catch (err) {
    // REASON: EEXIST means the name belongs to another file, which must never be deleted.
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      try { remove(path); } catch { /* REASON: The copy error below is the one to report, not a failed cleanup. */ }
    }
    return fail(`Cannot copy the image into uploads: ${err instanceof Error ? err.message : String(err)}`, "file-error");
  }

  // REASON: For page/full captures, the focused page's URL is read so the picker's
  // marker line can say which page was captured. The element path is unchanged
  // because its geometry line already carries the context.
  const pageUrl = (mode === "page" || mode === "full") && args.pageUrl !== false
    ? await (deps?.pageUrl ?? (() => focusedTabUrl(defaultCdpRunner)))().catch(() => null)
    : null;

  const marker = `[image: ${path}]`;
  const size = imageSize(path);
  const prompt = seePrompt(mode, geometry, selector, jpegQuality);
  // INFO: `selector` is present only when one was used; page/full/file captures omit it.
  const data = {
    path, url: `/my/api/upload-list/${name}`, marker, mode, bytes,
    ...(selector ? { selector } : {}),
    ...(jpegQuality === undefined ? {} : { jpegQuality }),
    ...(pageUrl ? { pageUrl } : {}),
    ...size, ...geometry, prompt,
  };
  if (args.json === true || (deps?.isJsonMode ?? isJsonMode)()) return { success: true, message: marker, data };
  // REASON: Line 1 is always the bare marker so a pipe sees it first; the prompt follows a blank line.
  const quiet = args.quiet === true || args.prompt === false;
  console.log(quiet ? marker : `${marker}\n\n${prompt}`);
  // REASON: --pixels prints after the marker so line 1 stays pipe-safe, and a render
  // failure is only reported because the image itself is already saved and printed.
  if (args.pixels === true) {
    // REASON: Running the pixels command through aiTool keeps `see --pixels` and `pixels` in sync.
    const render = deps?.printPixels ?? renderPixels;
    try {
      const rendered = await render(path);
      if (!rendered.success) console.log(`(pixels could not read the image: ${rendered.message ?? "unknown error"})`);
    } catch (err) {
      console.log(`(pixels could not read the image: ${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return { success: true, message: "", data };
}

export const seeCommand: CLICommand<SeeDeps, SeeArgs, any> = {
  name: "see",
  description: "Take a screenshot of the connected browser (via use-cdp-cli), of the macOS desktop (--desktop / --region; needs Screen Recording permission and captures everything on screen), or attach an image file, saved to uploads and printed as an [image: <path>] marker followed by a visual-verify prompt (--quiet for the marker alone); --pixels also prints the image as text",
  inputSchema: SeeArgsSchema,
  execute: (args) => see(args as SeeArgs),
  create: (deps) => (args) => see(args as SeeArgs, deps),
  positionalKeys: ["target"],
  usage: ["use-code-cli see [<selector>] [options]"],
  examples: [
    "use-code-cli see '#app header'",
    "use-code-cli see",
    "use-code-cli see --full",
    "use-code-cli see --file ./mockup.png",
    "use-code-cli see --desktop",
    "use-code-cli see --tab 2 '#app header'",
    "use-code-cli see --region 0,0,800,600 --quiet",
    "use-code-cli see --display 2",
    "use-code-cli see --quiet",
    "use-code-cli see --pixels",
  ],
};
