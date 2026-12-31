/**
 * REASON: The selector picker's maths and text rules live apart from SelectorPicker.client.tsx, with no DOM,
 * React or sibling .client import, so client components and plain modules can both import them.
 */
import {
  ADVISORY_BOX_CAP,
  NODE_FLAG_STABLE_ID,
  NODE_FLAG_TESTID,
  type PageMeta,
  type PickCapture,
  type PickNode,
  type TabPin,
  type TabRow,
  TAB_NOT_FRONT,
  type ScanRow,
} from "../../../../lib/see-pick";
import { reconcileCapture } from "../../../../lib/capture-size";
import { shellQuote } from "../../../../lib/shell-quote";

/** INFO: Milliseconds a touch is held before aiming starts. Tuned with synthetic pointers only, not on real devices. */
export const HOLD_MS = 300;
/** INFO: Screen px a pointer may move and still count as a tap, at any zoom. */
export const TAP_SLOP = 10;
/** INFO: Screen px the aim point sits above the finger, so the finger does not cover it. */
export const AIM_OFFSET = 40;

/** INFO: `width` and `height` are the picture's real size in px, present when the server sent it. */
export type CaptureMeta = PageMeta & { mode: "page" | "full"; width?: number; height?: number; warning?: string };
export interface Rect {
  i: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** INFO: Lowercase tag name, from the dump row's 7th column. */
  tag: string;
}

/** INFO: Converts image px to document CSS px. Page captures start at the scroll offset, full captures at 0,0. */
export function imageToDoc(px: number, py: number, cap: CaptureMeta): { x: number; y: number } {
  if (cap.mode === "page") return { x: px / cap.dpr + cap.scroll.x, y: py / cap.dpr + cap.scroll.y };
  return { x: px / cap.dpr, y: py / cap.dpr };
}

/** INFO: Converts a document CSS px rect to image px. Page captures subtract the scroll offset. */
export function docRectToImage(r: { x: number; y: number; w: number; h: number }, cap: CaptureMeta) {
  const sx = cap.mode === "page" ? cap.scroll.x * cap.dpr : 0;
  const sy = cap.mode === "page" ? cap.scroll.y * cap.dpr : 0;
  return { x: r.x * cap.dpr - sx, y: r.y * cap.dpr - sy, w: r.w * cap.dpr, h: r.h * cap.dpr };
}

/** INFO: Result in image px. Without a size from the file, a page capture is the viewport and a full capture the document. */
export function captureImageSize(cap: CaptureMeta): { w: number; h: number } {
  // REASON: The file's own size wins, because the capture tool may have left out a part of the page.
  if (cap.width && cap.height) return { w: cap.width, h: cap.height };
  const src = cap.mode === "page" ? cap.viewport : cap.doc;
  return { w: Math.round(src.w * cap.dpr), h: Math.round(src.h * cap.dpr) };
}

/** INFO: Zoom factors, where 1 is fit to width: 0.25 is 25% and 8 is 800%. */
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 8;
/** INFO: Fit to width, shown as 100%. It is always one of ZOOM_STOPS. */
export const ZOOM_FIT = 1;
/**
 * REASON: The −/+ buttons and keys walk fixed stops because a constant factor gives odd percentages (67%, 44%,
 * 30%) and a constant step is too slow at the top or too coarse at the bottom. Stops also make + then −
 * exactly reversible.
 */
const ZOOM_STOPS: number[] = [ZOOM_MIN, 0.33, 0.5, 0.67, 0.75, ZOOM_FIT, 1.25, 1.5, 2, 3, 4, 6, ZOOM_MAX];

/**
 * INFO: How the screenshot sits in its scroll container. `fit` is display px per image px at zoom 1, `zoom`
 * multiplies it, and `scrollX`/`scrollY` are the container's scrollLeft/scrollTop in display px.
 */
export interface PreviewView {
  fit: number;
  zoom: number;
  scrollX: number;
  scrollY: number;
}

/** INFO: Display px per image px. */
export const viewScale = (v: Pick<PreviewView, "fit" | "zoom">) => v.fit * v.zoom;

/** INFO: `vx`/`vy` are CSS px from the container's top-left; the result is in image px. */
export function viewToImage(vx: number, vy: number, v: PreviewView): { px: number; py: number } {
  const s = viewScale(v);
  return { px: (vx + v.scrollX) / s, py: (vy + v.scrollY) / s };
}

/** INFO: Inverse of viewToImage: takes image px, returns CSS px from the container's top-left. */
export function imageToView(px: number, py: number, v: PreviewView): { vx: number; vy: number } {
  const s = viewScale(v);
  return { vx: px * s - v.scrollX, vy: py * s - v.scrollY };
}

/** INFO: Takes CSS px from the container's top-left, returns document CSS px, or null when the point is off the image. */
export function viewToDoc(vx: number, vy: number, v: PreviewView, cap: CaptureMeta, image: { w: number; h: number }): { x: number; y: number } | null {
  const { px, py } = viewToImage(vx, vy, v);
  if (px < 0 || py < 0 || px >= image.w || py >= image.h) return null;
  return imageToDoc(px, py, cap);
}

export const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number.isFinite(z) ? z : ZOOM_FIT));

/**
 * REASON: A wheel or pinch can leave the zoom between two stops, so a press goes to the next stop beyond it.
 * The press then always moves and never snaps backwards. `dir` is 1 for +, -1 for −.
 */
export function zoomStep(zoom: number, dir: 1 | -1): number {
  const z = clampZoom(zoom);
  // REASON: A float zoom from the wheel or a pinch can miss its stop by rounding, and must still count as on it.
  const EPSILON = 1e-6;
  if (dir > 0) return ZOOM_STOPS.find((stop) => stop > z + EPSILON) ?? ZOOM_MAX;
  let below = ZOOM_MIN;
  for (const stop of ZOOM_STOPS) if (stop < z - EPSILON) below = stop;
  return below;
}

/**
 * INFO: Keeps the image point under container point (vx, vy) fixed: scroll' = (v + scroll)·(z'/z) − v.
 * Only the lower bound is clamped here, because the browser clamps the far edge itself.
 */
export function zoomAt(v: PreviewView, next: number, vx: number, vy: number): PreviewView {
  const zoom = clampZoom(next);
  const k = zoom / v.zoom;
  return { fit: v.fit, zoom, scrollX: Math.max(0, (vx + v.scrollX) * k - vx), scrollY: Math.max(0, (vy + v.scrollY) * k - vy) };
}

/** INFO: Converts a wheel deltaY to a zoom factor. A trackpad pinch also arrives here, as ctrl+wheel. */
export const wheelZoomFactor = (deltaY: number) => Math.exp(-deltaY * 0.0025);

/**
 * INFO: Least-movement scroll offset that brings [start, start+size) into a viewport of `viewport` px.
 * It is unchanged when the range is already visible.
 */
export function nearestScroll(start: number, size: number, scroll: number, viewport: number): number {
  if (viewport <= 0) return scroll;
  if (start < scroll) return Math.max(0, start);
  if (start + size > scroll + viewport) return Math.max(0, Math.min(start, start + size - viewport));
  return scroll;
}

/**
 * REASON: The API verifies a pick with elementFromPoint, which only works inside the current viewport, and it
 * never scrolls the user's page. A full-capture pick outside that viewport is therefore never verified.
 */
export function outsideViewport(cap: Pick<CaptureMeta, "scroll" | "viewport">, pt: { x: number; y: number }): boolean {
  return pt.x < cap.scroll.x || pt.y < cap.scroll.y || pt.x >= cap.scroll.x + cap.viewport.w || pt.y >= cap.scroll.y + cap.viewport.h;
}

/** REASON: A page capture holds only the viewport, so the document may continue below or beside it. 1px allows for rounding. */
export const pageCutOff = (cap: CaptureMeta) => cap.mode === "page" && (cap.doc.h > cap.viewport.h + 1 || cap.doc.w > cap.viewport.w + 1);

/** INFO: A box over the still for one match of the typed selector, in display px relative to the image canvas. */
interface AdvisoryBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * INFO: `rects` are document CSS px, already capped by the server at ADVISORY_BOX_CAP; `image` is the still's
 * size in px. A rect partly off the image is clipped to its edge, and one entirely off it is dropped.
 * No boxes are returned while a pick or hover box owns the still.
 */
export function advisoryBoxes(input: {
  rects: ReadonlyArray<{ x: number; y: number; w: number; h: number }> | null;
  capture: CaptureMeta | null;
  scale: number;
  image: { w: number; h: number };
  picked: boolean;
  hover: boolean;
}): AdvisoryBox[] {
  const { rects, capture, scale, image, picked, hover } = input;
  if (!rects || !capture || !scale || !image.w || !image.h || picked || hover) return [];
  const boxes: AdvisoryBox[] = [];
  for (const r of rects) {
    const e = docRectToImage(r, capture);
    const ax = Math.max(e.x, 0);
    const ay = Math.max(e.y, 0);
    const bx = Math.min(e.x + e.w, image.w);
    const by = Math.min(e.y + e.h, image.h);
    if (ax >= bx || ay >= by) continue;
    boxes.push({ left: ax * scale, top: ay * scale, width: (bx - ax) * scale, height: (by - ay) * scale });
  }
  return boxes;
}

/** INFO: `count` is every match, `cap` the most the server returns. Empty when the cap hid nothing. */
export function capMoreText(count: number, cap: number = ADVISORY_BOX_CAP): string {
  return count > cap ? `+${count - cap} more` : "";
}

export const rectOf = (n: PickNode): Rect => ({ i: n[0], x: n[1], y: n[2], w: n[3], h: n[4], tag: n[6] });
const contains = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const area = (r: Rect) => r.w * r.h;
const visible = (r: Rect) => r.w > 0 && r.h > 0;

/** REASON: Keyed by each node's own index, because a row's position in the dump is not guaranteed to equal it. */
function byIndex(nodes: readonly PickNode[]): Map<number, PickNode> {
  return new Map(nodes.map((n) => [n[0], n]));
}

/**
 * REASON: The smallest visible rect holding the point wins. A tie goes to the later row, because DOM order puts
 * descendants after ancestors, such as body after html.
 */
export function hitTest(nodes: readonly PickNode[], x: number, y: number): Rect | null {
  let best: Rect | null = null;
  for (const n of nodes) {
    const r = rectOf(n);
    if (!visible(r) || !contains(r, x, y)) continue;
    if (!best || area(r) < area(best) || (area(r) === area(best) && r.i > best.i)) best = r;
  }
  return best;
}

/**
 * REASON: Follows the dump's parent index, outermost first. Zero-size ancestors, such as display:contents wrappers,
 * are skipped because they have no box to show. A dangling or cyclic parent ends the walk.
 */
export function ancestry(nodes: readonly PickNode[], i: number): Rect[] {
  const map = byIndex(nodes);
  const out: Rect[] = [];
  const seen = new Set<number>();
  for (let n = map.get(i); n && !seen.has(n[0]); n = map.get(n[5])) {
    seen.add(n[0]);
    const r = rectOf(n);
    if (visible(r) || n[0] === i) out.unshift(r);
  }
  return out;
}

/** INFO: The Parent/Child path at a document point, outermost first. Empty when no element is there. */
export function chainAt(nodes: readonly PickNode[], x: number, y: number): Rect[] {
  const hit = hitTest(nodes, x, y);
  return hit ? ancestry(nodes, hit.i) : [];
}

/** INFO: `path` is outermost first. The step clamps at both ends, and an element not in the path gives the innermost one. */
export function step(path: readonly Rect[], currentI: number, dir: "parent" | "child"): Rect | null {
  if (path.length === 0) return null;
  const at = path.findIndex((r) => r.i === currentI);
  if (at < 0) return path[path.length - 1] ?? null;
  const next = Math.min(path.length - 1, Math.max(0, at + (dir === "parent" ? -1 : 1)));
  return path[next] ?? null;
}

/** INFO: True when the page scrolled between the element dump and the screenshot. */
export function isStale(capture: Pick<PickCapture["capture"], "scroll">, scrollAfter: { x: number; y: number } | null | undefined): boolean {
  return !!scrollAfter && (scrollAfter.x !== capture.scroll.x || scrollAfter.y !== capture.scroll.y);
}

/** INFO: True when the element is no longer where the dump put it, so the DOM changed since the capture. `tolerance` is CSS px. */
export function rectMoved(dumped: { x: number; y: number; w: number; h: number } | null | undefined, now: { x: number; y: number; w: number; h: number }, tolerance = 1): boolean {
  if (!dumped) return false;
  return (
    Math.abs(dumped.x - now.x) > tolerance ||
    Math.abs(dumped.y - now.y) > tolerance ||
    Math.abs(dumped.w - now.w) > tolerance ||
    Math.abs(dumped.h - now.h) > tolerance
  );
}

/**
 * REASON: Milliseconds without typing before the live match count runs. A count is a CLI round trip that costs
 * more than a keystroke, so 400 gives one request per pause and not one per character.
 */
export const LIVE_COUNT_DEBOUNCE_MS = 400;

/** INFO: Hover tag text, for example `button · 320×44`. */
export const tagLabel = (tag: string, r: { w: number; h: number }) => `${tag} · ${Math.round(r.w)}×${Math.round(r.h)}`;

/**
 * REASON: The tag goes above the box, or below it when there is no room above, and is clamped to `area` so it
 * stays inside the screenshot.
 */
export function placeTag(
  box: { left: number; top: number; width: number; height: number },
  tag: { width: number; height: number },
  area: { width: number; height: number },
  gap = 4,
): { left: number; top: number } {
  const above = box.top - tag.height - gap;
  const top = above >= 0 ? above : box.top + box.height + gap;
  const clamp = (v: number, max: number) => Math.max(0, Math.min(v, Math.max(0, max)));
  return { left: clamp(box.left, area.width - tag.width), top: clamp(top, area.height - tag.height) };
}

/**
 * INFO: `ref` is a snapshot ref such as `@e12`, `shadow` is a `host >>> inner` path across shadow roots, and
 * `css` is anything else.
 */
type SelectorKind = "css" | "ref" | "shadow";

const REF_RE = /^@e\d+$/;
/** REASON: The separator is not valid CSS, so it never collides with a real selector. */
export const SHADOW_SEP = ">>>";

/**
 * REASON: The kind comes from the selector text alone, so a picked and a typed selector are treated the same.
 * Whether a `shadow` path can be measured is decided by resolverAvailable().
 */
export function classify(selector: string): SelectorKind {
  const s = selector.trim();
  if (REF_RE.test(s)) return "ref";
  if (s.includes(SHADOW_SEP)) return "shadow";
  return "css";
}

/**
 * REASON: Whether `get count` and `see` can resolve a `>>>` path. The added command's note, the kind badge and the
 * notices all read this one flag, so they cannot disagree.
 */
export function resolverAvailable(): boolean {
  // REASON: A constant, because the pinned use-cdp-cli supports `>>>`. A probe through the count route proves
  // nothing, since that route resolves `>>>` itself; a real probe must call use-cdp-cli directly.
  return true;
}

/** REASON: A leading "-" is blocked here because `see` rejects it too, with the same error wording. */
export function selectorProblem(selector: string): string | null {
  const s = selector.trim();
  if (!s) return "Enter a CSS selector or @ref.";
  if (s.startsWith("-")) return `Invalid selector "${s}": it must not start with "-".`;
  // REASON: A backtick would open a Markdown code span in the chat and garble the run command.
  if (s.includes("`")) return "Selector contains a backtick, which breaks the added command. Rename or adjust the attribute.";
  // REASON: A picked selector comes from page text and skips the input's newline stripping. A line break in it
  // would split the added one-line command.
  if (/[\u0000-\u001f\u007f]/.test(s)) return "Selector contains a line break or control character, which breaks the added command.";
  return null;
}

/**
 * REASON: Only a typed selector that could match is counted. A picked one already has its match count, an `@ref`
 * cannot be counted, and a count cannot run while the browser is down or the capture is not ready.
 */
export function liveCountEligible(input: {
  selector: string;
  fromPick: boolean;
  browserDown: boolean;
  captureReady: boolean;
}): boolean {
  const s = input.selector.trim();
  const kind = classify(s);
  const countable = kind === "css" || (kind === "shadow" && resolverAvailable());
  return !!s && !input.fromPick && !input.browserDown && input.captureReady && countable && selectorProblem(s) === null;
}

export type AppendNote =
  | { kind: "none" }
  | { kind: "multi"; count: number }
  | { kind: "ref" }
  | { kind: "shadow" }
  | { kind: "no-match" }
  | { kind: "unreachable" };

/** INFO: Note wording for a `#` comment. NOTE_WORDS holds the same notes for use inside parentheses. */
const NOTE_TEXT = {
  ref: "content only: no size check",
  shadow: "content only: no size check (shadow DOM)",
  "no-match": "no match when added",
  unreachable: "not checked: browser unreachable",
} as const;

/** REASON: Control characters and backticks are replaced so the value stays inside the one-line `#` comment. */
export function sanitizeContextText(value: string): string {
  return value.replace(/[`\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * REASON: Userinfo is removed so credentials never reach the chat; the query and fragment are kept.
 * Returns "" when there is no usable text.
 */
export function sanitizePageUrl(raw: string | undefined | null): string {
  if (!raw) return "";
  const clean = sanitizeContextText(raw);
  if (!clean) return "";
  try {
    const u = new URL(clean);
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    // REASON: The text is not an absolute URL, so userinfo is stripped by pattern instead.
    return clean.replace(/\/\/[^@/\s]+@/g, "//");
  }
}

interface PageRequestContext {
  method?: string;
  target?: string;
}

/** INFO: For example `POST /path`. A missing target reads `POST (target unknown)`, and a missing method is left out. */
export function formatPageRequest(req: PageRequestContext | null | undefined): string {
  if (!req) return "";
  const method = sanitizeContextText(req.method ?? "");
  const target = sanitizeContextText(req.target ?? "");
  if (method && target) return `${method.toUpperCase()} ${target}`;
  if (target) return target;
  if (method) return `${method.toUpperCase()} (target unknown)`;
  return "";
}

/**
 * REASON: The URL is the captured page's, not the browser's current one. The request is added only when the picked
 * element had one, such as a form or link, and is never guessed from the tag. No URL gives "".
 */
export function pageContextSegment(input: { pageUrl?: string | null; pageRequest?: PageRequestContext | null }): string {
  const url = sanitizePageUrl(input.pageUrl);
  if (!url) return "";
  const req = formatPageRequest(input.pageRequest);
  return req ? `at ${url} · ${req}` : `at ${url}`;
}

/** INFO: What a command can say about its capture: the page, the element's request, the browser tab and the source folder. */
interface CommandContext {
  pageUrl?: string | null;
  pageRequest?: PageRequestContext | null;
  /** REASON: The tab the capture came from, so `see --tab N` targets it again and not whichever tab is focused. */
  tab?: number | null;
  /** INFO: The folder that renders the page, present when the server matched it to one of this app's routes. */
  source?: string | null;
}

/** INFO: `use-code-cli see [--tab N] '<selector>'`, the runnable part shared by Copy command and Add to message. */
function seeCommand(selector: string, context?: CommandContext | null): string {
  const tab = typeof context?.tab === "number" ? ` --tab ${context.tab}` : "";
  return `use-code-cli see${tab} ${shellQuote(selector.trim())}`;
}

/** INFO: Format: `use-code-cli see [--tab N] '<selector>'  # note · at <url>`, with two spaces before the `#`. */
function commandText(selector: string, note: AppendNote, context?: CommandContext | null): string {
  const base = seeCommand(selector, context);
  const noteText = noteWords(note, NOTE_TEXT);
  const page = context ? pageContextSegment(context) : "";
  const parts = [noteText, page].filter(Boolean);
  const comment = parts.length > 0 ? `  # ${parts.join(" · ")}` : "";
  return base + comment;
}

/** INFO: The same notes as NOTE_TEXT, worded to sit in parentheses at the end of a sentence. */
const NOTE_WORDS = {
  ref: "content only, no size check",
  shadow: "content only, no size check, shadow DOM",
  "no-match": "no match when added",
  unreachable: "not checked, browser unreachable",
} as const;

/** INFO: `words` picks the wording: NOTE_TEXT for a `#` comment, NOTE_WORDS for parentheses. */
function noteWords(note: AppendNote, words: typeof NOTE_TEXT | typeof NOTE_WORDS = NOTE_WORDS): string {
  if (note.kind === "none") return "";
  if (note.kind === "multi") return `matches ${note.count} elements; first is used`;
  return words[note.kind];
}

/** INFO: The picture sent with a selector. `shows` has the same meaning as ContextPlan.shows. */
export interface PickShot {
  path: string;
  shows: NonNullable<ContextPlan["shows"]>;
}

const SHOT_SHOWS: Record<PickShot["shows"], string> = {
  page: "is the whole page, with the element boxed",
  around: "shows the part of the page around the element, which is boxed",
  part: "shows only a part of the element, which is boxed",
};

/** REASON: The first line of every picked-element block, so the agent knows what the lines below it are. */
export const PICK_HEADER = "Picked element (from the selector picker):";

/**
 * REASON: The page line is left out without a URL, and the tab part without a tab, so nothing is invented.
 * Format: `- Page: <url> (browser tab N), request: POST /path`.
 */
export function pageLine(input: { pageUrl?: string | null; pageRequest?: PageRequestContext | null; tab?: number | null }): string {
  const url = sanitizePageUrl(input.pageUrl);
  if (!url) return "";
  const tab = typeof input.tab === "number" ? ` (browser tab ${input.tab})` : "";
  const req = formatPageRequest(input.pageRequest);
  return `- Page: ${url}${tab}${req ? `, request: ${req}` : ""}`;
}

/**
 * REASON: Labeled lines tell the agent what each part is and why to run the command. There is no leading `!`,
 * which runs nothing mid-message, and no backticks, which would read as a quoted example.
 * Lines whose data is missing are left out.
 */
export function pickMessage(
  selector: string,
  note: AppendNote = { kind: "none" },
  context?: CommandContext | null,
  shot?: PickShot | null,
): string {
  const run = seeCommand(selector, context);
  const words = noteWords(note);
  const tail = words ? ` (${words})` : "";
  const lines = [PICK_HEADER];
  if (shot) {
    lines.push(`- Screenshot: [image: ${shot.path}]`);
    lines.push(`- Close-up: the screenshot ${SHOT_SHOWS[shot.shows]}. For a close-up of just this element, run: ${run}${tail}`);
  } else {
    lines.push(`- Close-up: for a picture of just this element, run: ${run}${tail}`);
  }
  const page = context ? pageLine(context) : "";
  if (page) {
    lines.push(page);
    const source = sourceLine(context?.source);
    if (source) lines.push(source);
  }
  return lines.join("\n");
}

/**
 * REASON: Names the folder that renders the page so the agent can open the code. The server sends it only for
 * this app's own pages that match a route, and without it there is no line.
 */
export function sourceLine(source: string | null | undefined): string {
  const folder = sanitizeContextText(source ?? "");
  return folder ? `- Source: ${folder}` : "";
}

/**
 * REASON: This is the exact clipboard text of Copy command. Its notes sit in a `#` comment so the line runs as-is
 * in a terminal.
 */
export function runLine(
  selector: string,
  note: AppendNote = { kind: "none" },
  context?: CommandContext | null,
): string {
  return commandText(selector, note, context);
}

const CAPTURE_HEADER: Record<CaptureData["mode"], string> = {
  element: "Element capture (from the selector picker):",
  page: "Page capture (from the selector picker):",
  full: "Full-page capture (from the selector picker):",
  file: "Image file (from the selector picker):",
  desktop: "Desktop capture (from the selector picker):",
};

/**
 * REASON: An element capture gets a `see --file` line, because an agent that cannot see images needs a command
 * that prints how to read the pixels. It gets no Page line, since the image is the element and not the page.
 * Without a mode, the marker is returned alone.
 */
export function markerLine(marker: string, input?: { mode?: CaptureData["mode"]; pageUrl?: string | null; source?: string | null } | null): string {
  if (!input?.mode) return marker;
  const lines = [CAPTURE_HEADER[input.mode], `- ${input.mode === "file" || input.mode === "desktop" ? "Image" : "Screenshot"}: ${marker}`];
  if (input.mode === "element") {
    const path = /^\[image: (.+)\]$/.exec(marker)?.[1];
    if (path) lines.push(`- Reading the image: if you cannot see images, run: ${fileCommandLine(path)}`);
  } else {
    const page = pageLine({ pageUrl: input.pageUrl });
    if (page) {
      lines.push(page);
      const source = sourceLine(input.source);
      if (source) lines.push(source);
    }
  }
  return lines.join("\n");
}

/** REASON: An image marker carries no command of its own, so this one prints the image-reading prompt from `see`. */
const fileCommandLine = (path: string) => `use-code-cli see --file ${shellQuote(path)}`;

/**
 * INFO: `matchCount` is the value from pick time or the last `get count` and is not refreshed here. `addAnyway`
 * means the user added a selector that matched nothing.
 */
export function appendNote(input: { selector: string; matchCount?: number | null; unreachable?: boolean; addAnyway?: boolean }): AppendNote {
  const kind = classify(input.selector);
  if (kind === "ref") return { kind: "ref" };
  // REASON: A `>>>` path is content-only just while no resolver exists; otherwise the normal CSS notes apply.
  if (kind === "shadow" && !resolverAvailable()) return { kind: "shadow" };
  if (input.unreachable) return { kind: "unreachable" };
  if (input.addAnyway) return { kind: "no-match" };
  if (typeof input.matchCount === "number" && input.matchCount > 1) return { kind: "multi", count: input.matchCount };
  return { kind: "none" };
}

/** REASON: The line always goes at the end, on its own line, so the user's text is never replaced. */
export function appendText(current: string, line: string): string {
  if (!current) return line;
  return current.endsWith("\n") ? current + line : `${current}\n${line}`;
}

export interface CaptureData {
  path: string;
  url: string;
  marker: string;
  /** INFO: `desktop` is a screen capture with no page and no rect, and is edited like a file. */
  mode: "element" | "page" | "full" | "file" | "desktop";
  selector?: string;
  rect?: { x: number; y: number; width: number; height: number };
  dpr?: number;
  pixels?: { width: number; height: number };
  /** INFO: The capture tool's own words when the picture lacks a part of the page. */
  warning?: string;
  /** INFO: The captured page's location.href, present when the capture could read it. */
  pageUrl?: string;
  /** INFO: The folder that renders `pageUrl`, present when it is one of this app's own pages. */
  source?: string;
  /** INFO: Set only when `see` captured again as JPEG because the PNG was over the size limit. */
  jpegQuality?: number;
}

/** INFO: Null for a normal PNG capture, which has no `jpegQuality`. */
export function jpegCaption(data: Pick<CaptureData, "jpegQuality">): string | null {
  const q = data.jpegQuality;
  return typeof q === "number" ? `Saved as JPEG (quality ${q}) to fit the size limit; fine text may look softer.` : null;
}

type Verdict =
  | { kind: "match" | "mismatch"; rect: { w: number; h: number }; dpr: number; expected: { w: number; h: number }; got: { w: number; h: number } }
  | { kind: "content" }
  | { kind: "page" };

/** REASON: Uses the same size rule as `see` (lib/capture-size), so the picker and the command never disagree. */
export function verdictOf(data: CaptureData): Verdict {
  const { rect, dpr, pixels } = data;
  if (rect && typeof dpr === "number" && pixels) {
    const { expected, isMatch } = reconcileCapture(rect, dpr, pixels);
    const got = { w: pixels.width, h: pixels.height };
    const kind = isMatch ? "match" : "mismatch";
    return { kind, rect: { w: rect.width, h: rect.height }, dpr, expected, got };
  }
  return data.mode === "page" || data.mode === "full" ? { kind: "page" } : { kind: "content" };
}

/** REASON: Shared by the scan/capture box and the tab alert, which compares titles to avoid showing the error twice. */
export const BROWSER_UNREACHABLE_TITLE = "Can't reach the browser.";

/**
 * INFO: T5 tab gone, T10 tab behind another, S6 no match, S8a browser unreachable, S8b hidden element,
 * S8c other failure, S8d image too large, S8d-full full-page scan too large, S8e zero-size element,
 * S8f browser timeout.
 */
type ErrorState = "T5" | "T10" | "S6" | "S8a" | "S8b" | "S8c" | "S8d" | "S8d-full" | "S8e" | "S8f";

/**
 * REASON: Shown when the scanned page reports document.visibilityState "hidden". It is a note and not an error,
 * because the browser may still draw a background tab; if it does not, the capture stalls until it times out.
 */
export const TAB_NOT_IN_FRONT_NOTE = "This tab isn't in front in your browser. Bring it forward before capturing: a background tab may not be drawn, and the capture can time out.";

/** INFO: The browser is connected, but a command ran out of time. */
const BROWSER_TIMEOUT_TITLE = "The browser didn't respond in time.";

export interface ErrorView {
  state: ErrorState;
  title: string;
  /** INFO: The original error text, shown unchanged under the title. */
  detail: string;
  /** INFO: Explanation shown between the title and the next step. */
  body?: string;
  hint?: string;
}

/** INFO: Copy for a full-page scan over the 10 MB image limit of `see`. */
const S8D_FULL = {
  title: "This page is too long to scan at once.",
  body: "The full-page image would be over the 10 MB limit. Text pages usually fit up to about 15,000 px tall; pages with many images reach the limit much sooner.",
  hint: "Scroll the page in your browser to the part you need, then choose Scan visible part. Or type a selector.",
} as const;

/**
 * REASON: The view is chosen by the API's error code, so changed error wording cannot break it. `scan` is "full"
 * for a Scan full page failure, where a too-large image needs its own advice.
 */
export function errorView(code: string | undefined, error: string, selector?: string, scan?: "page" | "full"): ErrorView {
  if (code === "too-large" && scan === "full") return { state: "S8d-full", ...S8D_FULL, detail: error };
  switch (code) {
    case "not-found":
      return { state: "S6", title: error, detail: "", hint: "Scan the page again: the DOM may have changed since the snapshot." };
    case "unreachable":
      return { state: "S8a", title: BROWSER_UNREACHABLE_TITLE, detail: error, hint: "Tried use-cdp-cli connect. Open Chrome (click Allow if it asks), then retry." };
    case "timeout":
      // REASON: A timeout is not `unreachable`: the connection is fine, so capture stays possible and Rescan is offered.
      return { state: "S8f", title: BROWSER_TIMEOUT_TITLE, detail: error, hint: "Try again (Retry or Rescan). If it keeps happening, bring the browser tab to the front first." };
    case "not-rendered":
      return { state: "S8b", title: "This element is hidden (display:none, visibility:hidden or a hidden parent), so there is nothing to capture.", detail: error };
    case "zero-size":
      return { state: "S8e", title: "This element has zero width or height, so there is nothing to capture. Try ↑ Parent.", detail: error };
    case "too-large":
      return { state: "S8d", title: "Capture failed.", detail: error };
    // REASON: The tab was behind another one and nothing was read, so this must not say "no match" or "failed".
    case TAB_NOT_FRONT:
      return { state: "T10", title: error, detail: "", hint: TAB_BRING_BACK_HINT };
    case "tab-gone":
    case "no-page":
      return { state: "T5", ...tabErrorView(code, error) };
    default: {
      const refHint = code === "no-image" && selector && classify(selector) === "ref" ? "If this is an @ref, try a CSS selector for a clearer error." : undefined;
      return { state: "S8c", title: "Capture failed.", detail: error, ...(refHint ? { hint: refHint } : {}) };
    }
  }
}

export const matchesText = (n: number) => `${n} match${n === 1 ? "" : "es"}`;

/**
 * INFO: Null for a selector that can be measured. An `@ref` is always content-only; a `>>>` path is content-only
 * just while resolverAvailable() is false.
 */
export function contentOnlyNotice(selector: string): string | null {
  const kind = classify(selector);
  if (kind === "ref") {
    return "@ref captures carry no rect, dpr or pixel size, so there is no size check. Use them to confirm what is shown, not how big it is. For measurable or legibility checks, re-capture with a CSS selector.";
  }
  if (kind === "shadow" && !resolverAvailable()) {
    return "Shadow-DOM captures carry no rect, dpr or pixel size while the root-aware resolver is disabled, so there is no size check. Use them to confirm what is shown, not how big it is.";
  }
  return null;
}

export function kindBadgeLabel(selector: string): { icon: "measurable" | "content"; text: string } {
  const kind = classify(selector);
  if (kind === "ref") return { icon: "content", text: "Content only · @ref" };
  if (kind === "shadow" && !resolverAvailable()) return { icon: "content", text: "Content only · shadow" };
  return { icon: "measurable", text: "Measurable · CSS" };
}

/** INFO: Screen-reader text for a new pick. `unverified` matches the visible "Not verified" caption. */
export function pickedAnnouncement(selector: string, matchCount: number, unverified = false): string {
  const tail = unverified ? ", not verified." : ".";
  const kind = classify(selector);
  if (kind === "ref") return `Picked ${selector}, content only${tail}`;
  if (kind === "shadow" && !resolverAvailable()) return `Picked ${selector}, content only${tail}`;
  return `Picked ${selector}, measurable, ${matchesText(matchCount)}${tail}`;
}

/** INFO: True only when the pick failed verification because `point` (document CSS px) is outside the captured viewport. */
export function pickUnverified(
  result: { verified: boolean; adjusted: boolean },
  point: { x: number; y: number } | null,
  cap: Pick<CaptureMeta, "scroll" | "viewport"> | null,
): boolean {
  return !result.verified && !result.adjusted && !!point && !!cap && outsideViewport(cap, point);
}

const INTERACTIVE_ROLES = new Set(["link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "slider", "spinbutton", "switch", "tab", "menuitem", "option"]);
const LANDMARK_ROLES = new Set(["banner", "navigation", "main", "contentinfo", "complementary", "form", "region", "search"]);

/** INFO: Landmarks and headings are drawn as group rows, which can be picked; the rows after them are indented one step. */
const isGroupRole = (role: string) => role === "heading" || LANDMARK_ROLES.has(role);

/** INFO: The list's default filter. In a PickNode, column 7 is the role and column 9 the flag bits. */
export function isInteresting(n: PickNode): boolean {
  return INTERACTIVE_ROLES.has(n[7]) || isGroupRole(n[7]) || (n[9] & (NODE_FLAG_TESTID | NODE_FLAG_STABLE_ID)) !== 0;
}

/** INFO: For example `heading 2` for an h2: the API sends only the role, so the level comes from the tag. */
export function roleLabel(n: PickNode): string {
  const role = n[7];
  const level = /^h([1-6])$/.exec(n[6]);
  return role === "heading" && level ? `heading ${level[1]}` : role;
}

export const NO_NAME = "(no name)";

/** INFO: True when any part of the element was inside the viewport at capture time. */
export function inViewAtCapture(n: PickNode, cap: Pick<CaptureMeta, "scroll" | "viewport">): boolean {
  const [, x, y, w, h] = n;
  const { x: sx, y: sy } = cap.scroll;
  return x < sx + cap.viewport.w && x + w > sx && y < sy + cap.viewport.h && y + h > sy;
}

/** INFO: The most option rows the list shows. */
const LIST_CAP = 2000;
type ListSection = "view" | "rest";
export type ListItem =
  | { kind: "section"; section: ListSection; label: string }
  | { kind: "option"; i: number; node: PickNode; group: boolean; indent: boolean; section: ListSection | null; name: string };

export const SECTION_LABEL: Record<ListSection, string> = { view: "In view when captured", rest: "Rest of the page" };

export interface ListModel {
  items: ListItem[];
  /** INFO: Option rows only, in the order the keyboard walks them. */
  options: Extract<ListItem, { kind: "option" }>[];
  /** INFO: Matching rows before the cap. */
  total: number;
  capped: boolean;
}

const fmt = (n: number) => n.toLocaleString("en-US");

/**
 * INFO: Rows stay in DOM order. A page capture lists only in-view rows; a full capture splits them into in view
 * and rest. `limit` counts rows after filtering and is filled from the in-view rows first.
 */
export function buildList(nodes: readonly PickNode[], cap: CaptureMeta, showAll: boolean, limit = LIST_CAP, query?: string): ListModel {
  const terms = queryTerms(query);
  const kept0 = showAll ? nodes : nodes.filter(isInteresting);
  const kept = terms.length ? kept0.filter((n) => matchesQuery(n, terms)) : kept0;
  const view: PickNode[] = [];
  const rest: PickNode[] = [];
  for (const n of kept) (inViewAtCapture(n, cap) ? view : rest).push(n);
  const full = cap.mode === "full";
  const total = full ? kept.length : view.length;
  const takeView = view.slice(0, limit);
  const takeRest = full ? rest.slice(0, Math.max(0, limit - takeView.length)) : [];
  const items: ListItem[] = [];
  const run = (rows: PickNode[], section: ListSection | null) => {
    // REASON: The header waits for a first row, so a section with no rows left after filtering shows no header.
    let headerPushed = false;
    let underGroup = false;
    for (const node of rows) {
      if (section && !headerPushed) {
        items.push({ kind: "section", section, label: SECTION_LABEL[section] });
        headerPushed = true;
      }
      const group = isGroupRole(node[7]);
      if (group) underGroup = true;
      items.push({ kind: "option", i: node[0], node, group, indent: !group && underGroup, section, name: node[8] || NO_NAME });
    }
  };
  run(takeView, full ? "view" : null);
  run(takeRest, full ? "rest" : null);
  const options = items.filter((it): it is Extract<ListItem, { kind: "option" }> => it.kind === "option");
  return { items, options, total, capped: total > options.length };
}

export const LIST_VISIBLE_NOTE = "Showing elements in the visible part of the page.";

export function listCapNotice(model: Pick<ListModel, "total" | "options">, showAll: boolean): string {
  return showAll
    ? `Showing the first ${fmt(model.options.length)} of ${fmt(model.total)} elements. Turn off Show all, type a selector, or pick on the page, to reach the rest.`
    : `Showing the first ${fmt(model.options.length)} of ${fmt(model.total)} matching elements. Type a selector, or pick on the page, to reach the rest.`;
}

/** INFO: `page` means only the visible part was captured; `full` means the whole page was. */
export function listEmptyText(mode: "page" | "full"): string {
  return mode === "full"
    ? "No buttons, links, fields, headings or landmarks on this page."
    : "No buttons, links, fields, headings or landmarks in the visible part of the page.";
}

/** REASON: Announced once per load. A capped list reads out the cap notice, so the missing rows are not hidden. */
export function listAnnouncement(model: Pick<ListModel, "total" | "options" | "capped">, showAll: boolean): string {
  if (model.capped) return listCapNotice(model, showAll);
  const n = model.options.length;
  return `${fmt(n)} element${n === 1 ? "" : "s"} listed.`;
}

export function queryTerms(query: string | undefined): string[] {
  return (query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * INFO: Searches the role label, name and tag, never the selector or element id. Every term must appear,
 * each as a substring anywhere in that text.
 */
export function matchesQuery(n: PickNode, terms: readonly string[]): boolean {
  if (!terms.length) return true;
  const text = `${roleLabel(n)}, ${n[8] || NO_NAME} ${n[6]}`.toLowerCase();
  return terms.every((t) => text.includes(t));
}

/** INFO: Format: `<role>, <name>`, then `, in view` or `, below the visible part` in a full capture, then `, group`. */
export function optionName(item: Extract<ListItem, { kind: "option" }>): string {
  const where = item.section === "view" ? ", in view" : item.section === "rest" ? ", below the visible part" : "";
  return `${roleLabel(item.node)}, ${item.name}${where}${item.group ? ", group" : ""}`;
}

/** INFO: ARIA APG type-ahead: the next option whose name starts with `typed`, wrapping. A repeated single key cycles. */
export function typeAhead(options: readonly { name: string }[], from: number, typed: string): number {
  const q = typed.toLowerCase();
  if (!q || !options.length) return from;
  const cycle = q.length === 1 || [...q].every((c) => c === q[0]);
  const needle = cycle ? q[0]! : q;
  const start = cycle ? from + 1 : Math.max(from, 0);
  for (let k = 0; k < options.length; k++) {
    const at = (start + k + options.length) % options.length;
    const name = options[at]!.name;
    if (name !== NO_NAME && name.toLowerCase().startsWith(needle)) return at;
  }
  return from;
}

/**
 * REASON: An in-view row sends the centre of its visible part so the API can verify the pick there. A row out of
 * view sends no point, because the API can only check inside the viewport.
 */
export function listPickRequest(n: PickNode, cap: Pick<CaptureMeta, "scroll" | "viewport">): { i: number; keep: true; x?: number; y?: number } {
  if (!inViewAtCapture(n, cap)) return { i: n[0], keep: true };
  const [, x, y, w, h] = n;
  const left = Math.max(x, cap.scroll.x);
  const top = Math.max(y, cap.scroll.y);
  const right = Math.min(x + w, cap.scroll.x + cap.viewport.w);
  const bottom = Math.min(y + h, cap.scroll.y + cap.viewport.h);
  return { i: n[0], keep: true, x: (left + right) / 2, y: (top + bottom) / 2 };
}

export const NOT_VERIFIED_OUTSIDE = "Not verified (outside the visible area)";
const NOT_VERIFIED_COVERED = "Not verified (another element is on top)";

/**
 * REASON: A pick aimed inside an open shadow root lands on its host. The pick is kept, because the host may be what
 * the user aimed at, so this caption only informs.
 */
export const SHADOW_HOST_CAPTION = "This is a shadow host — elements inside its shadow root are not selectable.";

/** INFO: The API sets `shadowHost` only for hosts with an open shadow root. */
export function shadowHostCaption(result: { shadowHost?: true }): string | null {
  return result.shadowHost ? SHADOW_HOST_CAPTION : null;
}

/** INFO: `sentPoint` tells the two failures apart: with a point the element was covered, without one it was out of view. */
export function listPickCaption(verified: boolean, sentPoint: boolean): string | null {
  if (verified) return null;
  return sentPoint ? NOT_VERIFIED_COVERED : NOT_VERIFIED_OUTSIDE;
}

/** INFO: CSS px of context kept on every side of the element. */
const PREVIEW_CONTEXT = 24;
/** INFO: The smallest context box, in CSS px. */
const PREVIEW_MIN = { w: 160, h: 100 } as const;
/** INFO: The most pane px per CSS px, so a small element is not enlarged past 2×. */
const PREVIEW_MAX_SCALE = 2;
/** INFO: Inner size in px of the crop box: 256×160 in the 264px dialog pane, 112 tall in the 120px sheet strip. */
export const PREVIEW_BOX = { dialog: { w: 256, h: 160 }, sheet: { w: 256, h: 112 } } as const;

export const PREVIEW_TEXT = {
  none: "Move through the list to see each element here.",
  nosize: "This element has no size, so there is nothing to show.",
  outside: "Below the visible part of the page. Scan full page to see it.",
  missing: "This part of the page is not in the picture.",
} as const;

type PreviewCrop =
  | { kind: "nosize" }
  | { kind: "outside" }
  | {
      kind: "crop";
      /** INFO: Pane px per image px. The image is placed with `translate(tx, ty) scale(scale)` from its top-left. */
      scale: number;
      tx: number;
      ty: number;
      /** INFO: The element's visible part in pane px, drawn as the outline. */
      box: { left: number; top: number; width: number; height: number };
      /** INFO: Sides where the element continues past the captured image, drawn dashed. */
      clipped: { top: boolean; right: boolean; bottom: boolean; left: boolean };
    };

/**
 * INFO: `r` is document CSS px, `image` is image px and `pane` is pane px. The crop is the element's part inside
 * the image plus its context, fitted to the pane and centred on the element.
 */
export function previewCrop(r: { x: number; y: number; w: number; h: number }, cap: CaptureMeta, image: { w: number; h: number }, pane: { w: number; h: number }): PreviewCrop {
  if (r.w <= 0 || r.h <= 0) return { kind: "nosize" };
  const e = docRectToImage(r, cap);
  const ax = Math.max(e.x, 0);
  const ay = Math.max(e.y, 0);
  const bx = Math.min(e.x + e.w, image.w);
  const by = Math.min(e.y + e.h, image.h);
  if (ax >= bx || ay >= by) return { kind: "outside" };
  const cssW = (bx - ax) / cap.dpr;
  const cssH = (by - ay) / cap.dpr;
  const ctxW = Math.max(cssW + 2 * PREVIEW_CONTEXT, PREVIEW_MIN.w);
  const ctxH = Math.max(cssH + 2 * PREVIEW_CONTEXT, PREVIEW_MIN.h);
  const perCss = Math.min(pane.w / ctxW, pane.h / ctxH, PREVIEW_MAX_SCALE);
  const scale = perCss / cap.dpr;
  const tx = pane.w / 2 - ((ax + bx) / 2) * scale;
  const ty = pane.h / 2 - ((ay + by) / 2) * scale;
  return {
    kind: "crop",
    scale,
    tx,
    ty,
    box: { left: ax * scale + tx, top: ay * scale + ty, width: (bx - ax) * scale, height: (by - ay) * scale },
    clipped: { top: e.y < 0, right: e.x + e.w > image.w, bottom: e.y + e.h > image.h, left: e.x < 0 },
  };
}

/** INFO: All values are percentages of the document height: the element's middle, and the viewport at capture time. */
export function locationStrip(r: { y: number; h: number }, cap: Pick<CaptureMeta, "scroll" | "viewport" | "doc">) {
  const H = Math.max(1, cap.doc.h);
  const pct = (v: number) => Math.min(100, Math.max(0, (v / H) * 100));
  return { tick: pct(r.y + r.h / 2), viewport: { top: pct(cap.scroll.y), height: pct(cap.scroll.y + cap.viewport.h) - pct(cap.scroll.y) } };
}

/** INFO: Longest edge of the context image in px. The image is drawn at 1 px per CSS px. */
export const CONTEXT_MAX_EDGE = 1600;
/** INFO: Characters, counting the ellipsis of a cut label. */
const CONTEXT_LABEL_MAX = 40;
export const CONTEXT_ATTACH_FAILED = "Couldn't attach the screenshot; the selector was added.";
/** INFO: Shown before Add. CONTEXT_MISSING confirms it after, for screen readers only, as the picker is closed by then. */
export const CONTEXT_WILL_SKIP = "Your selection is not in this picture: the selector will be added without a screenshot.";
export const CONTEXT_MISSING = "The selector was added without a screenshot: this part of the page is not in the picture.";
/** INFO: The before and after texts for a selector the scan cannot place: an `@ref`, no browser, or a changed page. */
export const CONTEXT_WILL_SKIP_UNPLACED = "This selector's place in the picture is not known: it will be added without a screenshot.";
export const CONTEXT_MISSING_UNPLACED = "The selector was added without a screenshot: its place in the picture is not known.";

type CssRect = { x: number; y: number; w: number; h: number };

export interface ContextPlan {
  /** INFO: Source rect in capture image px. */
  src: CssRect;
  /** INFO: Output canvas size in px. */
  out: { w: number; h: number };
  /** INFO: The element's box in output px, or null when the picture does not show it. */
  box: { left: number; top: number; width: number; height: number } | null;
  label: string | null;
  /**
   * INFO: `page` is the whole page, `around` the part around the element, `part` only a part of the element, and
   * null means the element is not in the picture.
   */
  shows: "page" | "around" | "part" | null;
}

export function contextLabel(selector: string): string {
  const s = selector.trim();
  return s.length > CONTEXT_LABEL_MAX ? `${s.slice(0, CONTEXT_LABEL_MAX - 1)}…` : s;
}

const clampTo = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max));

/**
 * INFO: Result in document CSS px. A page capture gives its viewport. A full capture gives a viewport-sized window
 * centred on the element, or aligned to its start when the element is larger than the window. Sideways, the
 * window stays at the page's scroll position if that holds the whole element.
 */
function contextWindow(cap: CaptureMeta, rect: CssRect): CssRect {
  const { viewport: vp, scroll } = cap;
  if (cap.mode === "page") return { x: scroll.x, y: scroll.y, w: vp.w, h: vp.h };
  const along = (start: number, size: number, view: number, page: number) => {
    const length = Math.min(Math.max(view, Math.min(size, CONTEXT_MAX_EDGE)), page);
    return { start: clampTo(size <= length ? start + size / 2 - length / 2 : start, 0, page - length), length };
  };
  const down = along(rect.y, rect.h, vp.h, cap.doc.h);
  const across = along(rect.x, rect.w, vp.w, cap.doc.w);
  const stay = clampTo(scroll.x, 0, cap.doc.w - across.length);
  const inside = rect.x >= stay && rect.x + rect.w <= stay + across.length;
  return { x: inside ? stay : across.start, y: down.start, w: across.length, h: down.length };
}

/**
 * REASON: The result is where the scan had the element, since the picture shows that moment. `row` is the page's own
 * answer for which scan row it is. Without it, as after a reload, the current position counts only if the
 * scan has an element there, within 1px for rounding.
 */
export function placeInScan(rect: CssRect | undefined, nodes: readonly PickNode[], row?: ScanRow): CssRect | null {
  if (!rect) return null;
  if (row) {
    const scanned = nodes.find(([i]) => i === row.i);
    return scanned ? rectOf(scanned) : null;
  }
  const near = (a: number, b: number) => Math.abs(a - b) <= 1;
  const node = nodes.find(([, x, y, w, h]) => near(x, rect.x) && near(y, rect.y) && near(w, rect.w) && near(h, rect.h));
  return node ? rectOf(node) : null;
}

/**
 * REASON: `shows` is worked out from the pixels really present, because a capture tool may have left out a part of
 * the page. `target.rect` is the element's place in the picture, in document CSS px.
 */
export function contextPlan(cap: CaptureMeta, image: { w: number; h: number }, target: { rect: CssRect; selector: string }): ContextPlan {
  const win = contextWindow(cap, target.rect);
  const k = Math.min(1, CONTEXT_MAX_EDGE / Math.max(win.w, win.h));
  const s = docRectToImage(win, cap);
  const src = { x: Math.max(0, s.x), y: Math.max(0, s.y), w: Math.min(s.w, image.w - Math.max(0, s.x)), h: Math.min(s.h, image.h - Math.max(0, s.y)) };
  const out = { w: Math.max(1, Math.round((src.w / cap.dpr) * k)), h: Math.max(1, Math.round((src.h / cap.dpr) * k)) };
  const r = target.rect;
  // INFO: Right and bottom edges of the part of the page that is really drawn, in document CSS px.
  const right = win.x + src.w / cap.dpr;
  const bottom = win.y + src.h / cap.dpr;
  const visible = r.w > 0 && r.h > 0 && r.x < right && r.x + r.w > win.x && r.y < bottom && r.y + r.h > win.y;
  if (!visible) return { src, out, box: null, label: null, shows: null };
  const box = { left: (r.x - win.x) * k, top: (r.y - win.y) * k, width: r.w * k, height: r.h * k };
  // REASON: The 1px tolerance is needed because sizes are rounded and positions may not be.
  const whole = r.x >= win.x - 1 && r.y >= win.y - 1 && r.x + r.w <= right + 1 && r.y + r.h <= bottom + 1;
  const allOfPage = win.x <= 0 && win.y <= 0 && right >= cap.doc.w - 1 && bottom >= cap.doc.h - 1;
  return { src, out, box, label: contextLabel(target.selector), shows: !whole ? "part" : allOfPage ? "page" : "around" };
}

/** INFO: The sides of the mobile action rail that still hide content. */
export type RailOverflow = "none" | "start" | "end" | "both";

/**
 * REASON: The edge fades come from measured sizes alone, because a fade that wrongly promises more content is worse
 * than none. `end` shows at the start of the scroll and `start` at its end. The 1px tolerance is for
 * fractional layout widths.
 */
export function railOverflow(scrollWidth: number, clientWidth: number, scrollLeft: number): RailOverflow {
  if (!(clientWidth > 0) || scrollWidth <= clientWidth + 1) return "none";
  const ahead = scrollLeft + clientWidth < scrollWidth - 1;
  const behind = scrollLeft > 1;
  return ahead && behind ? "both" : ahead ? "end" : behind ? "start" : "none";
}

/**
 * REASON: A pin counts only while its index is still in the fresh list. The list can shrink after a tab closes or
 * the browser reconnects, and an old pin would then label the chip "tab 2 of 1".
 */
export function tabChipRow(rows: readonly TabRow[], selected: TabPin | null): TabRow | null {
  const pinned = selected ? rows.find((r) => r.index === selected.index) ?? null : null;
  return pinned ?? rows.find((r) => r.focused) ?? null;
}

/**
 * REASON: The accessible name states the index and total, since the chip may show only a number. A captured tab that
 * is not in the list gets no total, so it never reads "tab 5 of 3".
 */
export function tabChipLabel(rows: readonly TabRow[], row: TabRow | null): string {
  if (!row) return "Browser tab";
  return `Browser tab: tab ${row.index}${rows.includes(row) ? ` of ${rows.length}` : ""}`;
}

/** INFO: `desktop` is true in the dialog, which shows `Tab 2`; the mobile sheet shows the bare index. */
export function tabChipText(row: TabRow | null, desktop: boolean): string {
  if (!row) return desktop ? "Tab" : "";
  return desktop ? `Tab ${row.index}` : String(row.index);
}

/** INFO: Matched by URL, the only tab identity a capture carries. */
export function capturedTabIndex(rows: readonly TabRow[], captureUrl: string | null | undefined, focusedUrl: string | null): number | null {
  if (!captureUrl) return null;
  // REASON: The tab list has no URLs, so only the focused tab, whose URL is known, can be matched.
  if (focusedUrl && captureUrl === focusedUrl) return rows.find((r) => r.focused)?.index ?? null;
  return null;
}

export function staleTabBanner(captureTab: number | null, captureFragment: string | null, nowTab: number | null): string {
  const from = captureTab === null ? "the previous tab" : `tab ${captureTab}${captureFragment ? ` (${captureFragment})` : ""}`;
  return `This capture is from ${from}. You're now on ${nowTab === null ? "another tab" : `tab ${nowTab}`}.`;
}

/** INFO: Shared by every case where the pinned tab can no longer be trusted. */
const TAB_GONE_TEXT = "That tab is gone or changed. Pick a tab again.";
/** INFO: Follows a title such as "Tab 5 is not in front, so this can't be checked." */
const TAB_BRING_BACK_HINT = "Rescan to bring it back.";
export const TABS_EMPTY_TEXT = "No open tabs. Open a page in your browser, then Rescan.";
const TAB_SWITCH_FAILED_TEXT = "Couldn't switch tabs.";
/** REASON: Tells the user up front, because choosing a tab moves the real browser's focus. */
export const TAB_SWITCH_SIDE_EFFECT = "Choosing a tab brings it to the front in your browser.";

/**
 * INFO: `no-page` means the pinned page id has no page, and its original error is kept as the detail.
 * `tab-gone` has no detail to show.
 */
export function tabErrorView(code: string | undefined, error: string): { title: string; detail: string } {
  if (code === "tab-gone" || code === "no-page") return { title: TAB_GONE_TEXT, detail: code === "no-page" ? error : "" };
  if (code === "switch-failed") return { title: TAB_SWITCH_FAILED_TEXT, detail: error };
  if (code === "unreachable") return { title: BROWSER_UNREACHABLE_TITLE, detail: error };
  return { title: "Capture failed.", detail: error };
}

export function tabSelectedAnnouncement(row: TabRow): string {
  return `Tab ${row.index} selected: ${row.titleFragment}.`;
}

export function tabsAnnouncement(count: number): string {
  return `${count} browser tab${count === 1 ? "" : "s"}.`;
}

/**
 * REASON: The checkbox states what the user wants, which is to open the editor after a successful capture. It never
 * reflects the result of a capture.
 */
export function editChip(checked: boolean): { id: "editCapture"; label: string; checkbox: true; checked: boolean } {
  return { id: "editCapture", label: "Edit", checkbox: true, checked };
}
