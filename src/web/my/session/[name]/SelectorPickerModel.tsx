/**
 * Selector picker (phrase-14 spec v3.2 §2/§9, flow §3–§4): the pure maths and
 * text rules behind SelectorPicker.client.tsx. Leaf module: no DOM, no React,
 * no sibling .client imports. Parent/Child walk the dump's parent index
 * (true DOM ancestry, F2).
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

// The client derives its `+N more` cap from the same constant the route applies.
export { ADVISORY_BOX_CAP };

/** Touch tuning (OQ-10: tuned with synthetic pointers only; retune on real devices). */
export const HOLD_MS = 300;
export const TAP_SLOP = 10;
export const AIM_OFFSET = 40;

/** width/height: the picture's real size in px, when the server sent it. */
export type CaptureMeta = PageMeta & { mode: "page" | "full"; width?: number; height?: number; warning?: string };
export interface Rect {
  i: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Lowercase tag name from the dump's 7th column. */
  tag: string;
}

// ---- coordinates (Spike 1 rule, validated by Spike 2) ----------------------

/** Image px -> document CSS px. Page captures start at the scroll offset; full captures at 0,0. */
export function imageToDoc(px: number, py: number, cap: CaptureMeta): { x: number; y: number } {
  if (cap.mode === "page") return { x: px / cap.dpr + cap.scroll.x, y: py / cap.dpr + cap.scroll.y };
  return { x: px / cap.dpr, y: py / cap.dpr };
}

/** Document CSS rect -> image px rect: rect·dpr, minus scroll·dpr for page captures. */
export function docRectToImage(r: { x: number; y: number; w: number; h: number }, cap: CaptureMeta) {
  const sx = cap.mode === "page" ? cap.scroll.x * cap.dpr : 0;
  const sy = cap.mode === "page" ? cap.scroll.y * cap.dpr : 0;
  return { x: r.x * cap.dpr - sx, y: r.y * cap.dpr - sy, w: r.w * cap.dpr, h: r.h * cap.dpr };
}

/** The screenshot's pixel size: the file's own, else what the capture implies (page = viewport, full = document). */
export function captureImageSize(cap: CaptureMeta): { w: number; h: number } {
  // The file knows best: the capture tool may have left out a part of the page.
  if (cap.width && cap.height) return { w: cap.width, h: cap.height };
  const src = cap.mode === "page" ? cap.viewport : cap.doc;
  return { w: Math.round(src.w * cap.dpr), h: Math.round(src.h * cap.dpr) };
}

// ---- preview view: fit, zoom and container scroll (OQ-11 interim) ------------

/**
 * The stops the −/+ buttons and keys walk, as round percentages a reader can
 * name (25% … 800%). A fixed factor per press reads as 67%, 44%, 30%; a fixed
 * number of points per press is either 70 presses at the top or a jump the
 * whole image at the bottom. Stops give both ends a sane press count and keep
 * + then − exactly reversible. Wheel and pinch stay continuous between them.
 */
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 8;
/** Fit to width: the capture's own 100%, and always a stop. */
export const ZOOM_FIT = 1;
export const ZOOM_STOPS: number[] = [ZOOM_MIN, 0.33, 0.5, 0.67, 0.75, ZOOM_FIT, 1.25, 1.5, 2, 3, 4, 6, ZOOM_MAX];

/**
 * How the screenshot sits in its scroll container: `fit` = display px per
 * image px at zoom 1 (container width / image width), `zoom` multiplies it,
 * scroll is the container's scrollLeft/scrollTop in display px.
 */
export interface PreviewView {
  fit: number;
  zoom: number;
  scrollX: number;
  scrollY: number;
}

/** Display px per image px. */
export const viewScale = (v: Pick<PreviewView, "fit" | "zoom">) => v.fit * v.zoom;

/** Container point (CSS px from the container's top-left, as the pointer sees it) -> image px. */
export function viewToImage(vx: number, vy: number, v: PreviewView): { px: number; py: number } {
  const s = viewScale(v);
  return { px: (vx + v.scrollX) / s, py: (vy + v.scrollY) / s };
}

/** Image px -> container point (inverse of viewToImage). */
export function imageToView(px: number, py: number, v: PreviewView): { vx: number; vy: number } {
  const s = viewScale(v);
  return { vx: px * s - v.scrollX, vy: py * s - v.scrollY };
}

/** Container point -> document CSS px, or null off the image: display -> /zoom -> /fit -> doc. */
export function viewToDoc(vx: number, vy: number, v: PreviewView, cap: CaptureMeta, image: { w: number; h: number }): { x: number; y: number } | null {
  const { px, py } = viewToImage(vx, vy, v);
  if (px < 0 || py < 0 || px >= image.w || py >= image.h) return null;
  return imageToDoc(px, py, cap);
}

export const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number.isFinite(z) ? z : ZOOM_FIT));

/**
 * One −/+ press: the next stop below (dir -1) or above (dir 1) the current
 * zoom. A continuous zoom from the wheel or a pinch lands on the stop beyond
 * it, so a press always moves and never snaps backwards.
 */
export function zoomStep(zoom: number, dir: 1 | -1): number {
  const z = clampZoom(zoom);
  const EPSILON = 1e-6; // float zoom from wheel/pinch must not match the stop it sits on
  if (dir > 0) return ZOOM_STOPS.find((stop) => stop > z + EPSILON) ?? ZOOM_MAX;
  let below = ZOOM_MIN;
  for (const stop of ZOOM_STOPS) if (stop < z - EPSILON) below = stop;
  return below;
}

/**
 * Zoom to `next` keeping the image point under container point (vx, vy)
 * fixed: scroll' = (v + scroll)·(z'/z) − v, never below 0 (the browser
 * clamps the far edge itself).
 */
export function zoomAt(v: PreviewView, next: number, vx: number, vy: number): PreviewView {
  const zoom = clampZoom(next);
  const k = zoom / v.zoom;
  return { fit: v.fit, zoom, scrollX: Math.max(0, (vx + v.scrollX) * k - vx), scrollY: Math.max(0, (vy + v.scrollY) * k - vy) };
}

/** Ctrl/⌘+wheel (and trackpad pinch, which arrives as ctrl+wheel) -> zoom factor. */
export const wheelZoomFactor = (deltaY: number) => Math.exp(-deltaY * 0.0025);

/**
 * Scroll offset that brings [start, start+size) into a viewport of `viewport`
 * px with the least movement ("nearest"): unchanged when already visible.
 */
export function nearestScroll(start: number, size: number, scroll: number, viewport: number): number {
  if (viewport <= 0) return scroll;
  if (start < scroll) return Math.max(0, start);
  if (start + size > scroll + viewport) return Math.max(0, Math.min(start, start + size - viewport));
  return scroll;
}

/**
 * The doc point lies outside the browser viewport the capture was taken in.
 * Full-capture picks there are never verified (the API checks elementFromPoint
 * only inside the current viewport and never scrolls the user's page).
 */
export function outsideViewport(cap: Pick<CaptureMeta, "scroll" | "viewport">, pt: { x: number; y: number }): boolean {
  return pt.x < cap.scroll.x || pt.y < cap.scroll.y || pt.x >= cap.scroll.x + cap.viewport.w || pt.y >= cap.scroll.y + cap.viewport.h;
}

/** A page capture holds only the viewport; the document continues below or beside it. */
export const pageCutOff = (cap: CaptureMeta) => cap.mode === "page" && (cap.doc.h > cap.viewport.h + 1 || cap.doc.w > cap.viewport.w + 1);

// ---- OQ-25 (§3a.2): advisory boxes over the still ---------------------------

/** A drawable advisory box, in display px relative to the image canvas. */
export interface AdvisoryBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The advisory group for typed text (OQ-25, §3a.2 D1): one box per on-image
 * match, all equal (no rank, no mask, no tag). Rect x/y/w/h are document CSS px
 * from the rect route; `image` is the still's pixel size. A rect is dropped
 * when it is entirely off the image; a partially visible one is clipped to the
 * image edge, exactly as the user sees it. Nothing is drawn while a pick or
 * hover box owns the still, or with no capture/scale. A page that may have
 * changed since the capture still draws: the boxes are of the capture.
 * The cap (ADVISORY_BOX_CAP) is applied server-side; off-image adds no text.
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

/** The `+N more` suffix when the server cap hid matches; empty otherwise (§3a.2 D4). */
export function capMoreText(count: number, cap: number = ADVISORY_BOX_CAP): string {
  return count > cap ? `+${count - cap} more` : "";
}

// ---- hit-test and ancestry --------------------------------------------------

export const rectOf = (n: PickNode): Rect => ({ i: n[0], x: n[1], y: n[2], w: n[3], h: n[4], tag: n[6] });
const contains = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const area = (r: Rect) => r.w * r.h;
const visible = (r: Rect) => r.w > 0 && r.h > 0;

/** Nodes by dump index (rows are in DOM order and i is the row, but never assume it). */
function byIndex(nodes: readonly PickNode[]): Map<number, PickNode> {
  return new Map(nodes.map((n) => [n[0], n]));
}

/**
 * Hover hit-test: the smallest-area visible rect containing the point. Ties go
 * to the later row: DOM order puts descendants after ancestors (html/body).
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
 * True DOM ancestry of node i, outermost first, ending at i. Zero-size
 * ancestors (display:contents wrappers) are skipped: they have no box to show.
 * Stops on a dangling or cyclic parent rather than guessing.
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

/** The Parent/Child path at a doc point: the hit-test node's ancestry, outermost first. */
export function chainAt(nodes: readonly PickNode[], x: number, y: number): Rect[] {
  const hit = hitTest(nodes, x, y);
  return hit ? ancestry(nodes, hit.i) : [];
}

/** Parent/Child step along a path from the current node; clamps at both ends. */
export function step(path: readonly Rect[], currentI: number, dir: "parent" | "child"): Rect | null {
  if (path.length === 0) return null;
  const at = path.findIndex((r) => r.i === currentI);
  if (at < 0) return path[path.length - 1] ?? null;
  const next = Math.min(path.length - 1, Math.max(0, at + (dir === "parent" ? -1 : 1)));
  return path[next] ?? null;
}

// ---- staleness (V4) --------------------------------------------------------

/** The page scrolled between the dump and the screenshot. */
export function isStale(capture: Pick<PickCapture["capture"], "scroll">, scrollAfter: { x: number; y: number } | null | undefined): boolean {
  return !!scrollAfter && (scrollAfter.x !== capture.scroll.x || scrollAfter.y !== capture.scroll.y);
}

/** The picked element no longer sits where the dump put it: the DOM changed since the capture (R1). */
export function rectMoved(dumped: { x: number; y: number; w: number; h: number } | null | undefined, now: { x: number; y: number; w: number; h: number }, tolerance = 1): boolean {
  if (!dumped) return false;
  return (
    Math.abs(dumped.x - now.x) > tolerance ||
    Math.abs(dumped.y - now.y) > tolerance ||
    Math.abs(dumped.w - now.w) > tolerance ||
    Math.abs(dumped.h - now.h) > tolerance
  );
}

// ---- overlay geometry --------------------------------------------------------

/**
 * §3a.1 (OQ-24) D2: the live count while typing is idle-debounced. 400 ms is
 * long enough that a fast typist produces one request per pause, not one per
 * character (a CLI round trip already costs more than a keystroke).
 */
export const LIVE_COUNT_DEBOUNCE_MS = 400;

/** `button · 320×44`: the read-only hover tag (F1). */
export const tagLabel = (tag: string, r: { w: number; h: number }) => `${tag} · ${Math.round(r.w)}×${Math.round(r.h)}`;

/**
 * Tag position inside the screenshot (F4): above the box, flipped below when
 * there is no room, clamped to both edges.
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

// ---- selector text -----------------------------------------------------------

export type SelectorKind = "css" | "ref" | "shadow";

/** `@e12` = snapshot ref (content only); `host >>> inner` = cross-root (§3f); anything else = CSS. */
const REF_RE = /^@e\d+$/;
/** The cross-root separator (§3f.2 A): not valid CSS, so it never collides with a real selector. */
export const SHADOW_SEP = ">>>";

/**
 * The kind badge derives from the selector text, never from the path that
 * produced it (flow §7). `shadow` is a `>>>` path; whether it is measurable is
 * decided by `resolverAvailable()`, not by the kind alone.
 */
export function classify(selector: string): SelectorKind {
  const s = selector.trim();
  if (REF_RE.test(s)) return "ref";
  if (s.includes(SHADOW_SEP)) return "shadow";
  return "css";
}

/**
 * §3f.8 capability branch: is a root-aware resolver available to `get count` /
 * `see`? Variant A adds it; Variant B ships without one. The append token, the
 * badge and the note text are all derived from this single flag, so flipping
 * it when A lands needs no other change.
 */
export function resolverAvailable(): boolean {
  // §3f.9.6 flip criteria, both now met by the pinned use-cdp-cli: count resolves
  // (§3f.9.3) AND a `>>>` capture is measurable (rect/dpr/pixels of the inner
  // element, live-verified upstream). Flipped 2026-12-11 (JAMES-f5).
  //
  // Constant `true` per confirmed Q2 and WANDA's upstream ruling: a route-based
  // probe is structurally blind (the count route intercepts `>>>` itself before
  // use-cdp-cli is ever called), so it must never be the flip evidence. If a
  // probe is wanted later it must call use-cdp-cli DIRECTLY (countMatches with a
  // `>>>` selector), distinguish not-found from invalid-selector, and cache the
  // answer per session.
  return true;
}

/** Typed-selector validation (flow A4): empty blocked; a leading "-" blocked with see's wording. */
export function selectorProblem(selector: string): string | null {
  const s = selector.trim();
  if (!s) return "Enter a CSS selector or @ref.";
  if (s.startsWith("-")) return `Invalid selector "${s}": it must not start with "-".`;
  // A backtick in the added text would open a Markdown code span in the chat and garble the run command.
  if (s.includes("`")) return "Selector contains a backtick, which breaks the added command. Rename or adjust the attribute.";
  // Picked selectors come from the page (data-testid / id text) and skip the input's newline stripping;
  // a line break would split the appended one-line command.
  if (/[\u0000-\u001f\u007f]/.test(s)) return "Selector contains a line break or control character, which breaks the added command.";
  return null;
}

/**
 * §3a.1 (OQ-24) D2: should an idle-debounced `get count` fire for this field
 * text? Only a typed CSS selector that passes validation, is not a picked
 * selector (the pick's matchCount is authoritative), and while the browser is
 * reachable and the capture is ready. @ref, empty/invalid text and a browser
 * that is down never count.
 */
export function liveCountEligible(input: {
  selector: string;
  fromPick: boolean;
  browserDown: boolean;
  captureReady: boolean;
}): boolean {
  const s = input.selector.trim();
  const kind = classify(s);
  // §3f.9.5: a >>> path live-counts too once the resolver is available.
  const countable = kind === "css" || (kind === "shadow" && resolverAvailable());
  return !!s && !input.fromPick && !input.browserDown && input.captureReady && countable && selectorProblem(s) === null;
}

/** POSIX single-quoting, the same quoting `see` echoes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export type AppendNote =
  | { kind: "none" }
  | { kind: "multi"; count: number }
  | { kind: "ref" }
  | { kind: "shadow" }
  | { kind: "no-match" }
  | { kind: "unreachable" };

const NOTE_TEXT = {
  ref: "content only: no size check",
  shadow: "content only: no size check (shadow DOM)",
  "no-match": "no match when added",
  unreachable: "not checked: browser unreachable",
} as const;

/** Collapse whitespace/control chars and strip backticks so the value stays inside the one-line # comment. */
export function sanitizeContextText(value: string): string {
  return value.replace(/[`\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Page URL for the # comment: keep query, strip userinfo and fragment noise is kept only as-is;
 * userinfo is removed so credentials never leak into chat. Returns "" when unusable.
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
    // Not a parseable absolute URL: still return the sanitized text (no userinfo-stripping possible).
    return clean.replace(/\/\/[^@/\s]+@/g, "//");
  }
}

export interface PageRequestContext {
  method?: string;
  target?: string;
}

/** "POST /path" / "GET https://..." / "method unknown"; honest, never guessed from tag. */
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
 * OQ-26: the page-context segment appended inside the existing # comment.
 * "at <url>" always comes from the capture meta (captured page, not a live fetch).
 * The request part is present only when the picked element yielded one (form/anchor);
 * otherwise the method is omitted/unknown — never guessed from tag. No capture => "".
 */
export function pageContextSegment(input: { pageUrl?: string | null; pageRequest?: PageRequestContext | null }): string {
  const url = sanitizePageUrl(input.pageUrl);
  if (!url) return "";
  const req = formatPageRequest(input.pageRequest);
  return req ? `at ${url} · ${req}` : `at ${url}`;
}

/** Capture context a command can carry: the page it came from, its request, and its browser tab. */
export interface CommandContext {
  pageUrl?: string | null;
  pageRequest?: PageRequestContext | null;
  /** The browser tab the capture came from: `see --tab N` targets it again instead of whichever tab is focused. */
  tab?: number | null;
  /** The folder that renders the page, when the server matched it to one of this app's routes. */
  source?: string | null;
}

/** `use-code-cli see [--tab N] '<sel>'`: the runnable part shared by Copy command and Add to message. */
function seeCommand(selector: string, context?: CommandContext | null): string {
  const tab = typeof context?.tab === "number" ? ` --tab ${context.tab}` : "";
  return `use-code-cli see${tab} ${shellQuote(selector.trim())}`;
}

/**
 * The command text Copy command puts on the clipboard:
 * `use-code-cli see [--tab N] '<sel>'  # note`. Two spaces before "#".
 */
function commandText(selector: string, note: AppendNote, context?: CommandContext | null): string {
  const base = seeCommand(selector, context);
  const noteText = noteWords(note, NOTE_TEXT);
  const page = context ? pageContextSegment(context) : "";
  const parts = [noteText, page].filter(Boolean);
  const comment = parts.length > 0 ? `  # ${parts.join(" · ")}` : "";
  return base + comment;
}

/** The same notes as NOTE_TEXT, worded to sit in parentheses at the end of a sentence. */
const NOTE_WORDS = {
  ref: "content only, no size check",
  shadow: "content only, no size check, shadow DOM",
  "no-match": "no match when added",
  unreachable: "not checked, browser unreachable",
} as const;

/** A note's text from one wording table: NOTE_TEXT for a `#` comment, NOTE_WORDS for parentheses. */
function noteWords(note: AppendNote, words: typeof NOTE_TEXT | typeof NOTE_WORDS = NOTE_WORDS): string {
  if (note.kind === "none") return "";
  if (note.kind === "multi") return `matches ${note.count} elements; first is used`;
  return words[note.kind];
}

/** The picture that goes with a selector, and what it shows (see ContextPlan.shows). */
export interface PickShot {
  path: string;
  shows: NonNullable<ContextPlan["shows"]>;
}

const SHOT_SHOWS: Record<PickShot["shows"], string> = {
  page: "is the whole page, with the element boxed",
  around: "shows the part of the page around the element, which is boxed",
  part: "shows only a part of the element, which is boxed",
};

/** First line of every selector-picker block, so the agent knows what the lines below are. */
export const PICK_HEADER = "Picked element (from the selector picker):";

/**
 * "- Page: <url> (browser tab N)", plus the element's request when it yielded one.
 * No URL => no line (never invented); no tab => no "(browser tab N)".
 */
export function pageLine(input: { pageUrl?: string | null; pageRequest?: PageRequestContext | null; tab?: number | null }): string {
  const url = sanitizePageUrl(input.pageUrl);
  if (!url) return "";
  const tab = typeof input.tab === "number" ? ` (browser tab ${input.tab})` : "";
  const req = formatPageRequest(input.pageRequest);
  return `- Page: ${url}${tab}${req ? `, request: ${req}` : ""}`;
}

/**
 * The block Add to message appends for a selector (spec §1a, flow §4): labeled
 * lines that say what each part is and why to run the command. No backticks and
 * no leading `!`: a mid-message `!` runs nothing and a backtick span reads as a
 * quoted example. Lines whose data is missing are left out.
 *
 *   Picked element (from the selector picker):
 *   - Screenshot: [image: <path>]
 *   - Close-up: <what the screenshot shows>. For a close-up of just this element, run: use-code-cli see --tab N '<sel>'
 *   - Page: <url> (browser tab N)
 *   - Source: <folder that renders the page>/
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
 * "- Source: <folder>/": the folder that renders the page, so the agent can
 * open the code. The server sends it only for this app's own pages that match
 * a route; it is shown only under a Page line. Missing => no line.
 */
export function sourceLine(source: string | null | undefined): string {
  const folder = sanitizeContextText(source ?? "");
  return folder ? `- Source: ${folder}` : "";
}

/**
 * The exact text Copy command puts on the clipboard: a plain shell command
 * with its notes in a `#` comment, so it runs as-is in a terminal.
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
 * The block Add to message appends for an image capture, in the same labeled
 * form as pickMessage. An element capture adds a "Reading the image" line with
 * `see --file`: an agent that cannot see images needs a command to run to get
 * the prompt that explains how to read the pixels. It has no Page line: the
 * image is the element, not the page. Page/full/file captures add the Page
 * line when the URL is known, never an invented one. No input => marker alone.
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

/** The element image's marker has no command of its own; this one prints see's prompt. */
const fileCommandLine = (path: string) => `use-code-cli see --file ${shellQuote(path)}`;

/**
 * Which comment a selector line carries. @ref -> content only; unreachable
 * browser -> not checked (P2+P7); 0 matches after Add anyway -> no match (P7);
 * N>1 -> matches N (P6). N is the pick-time / get-count value, never refreshed.
 */
export function appendNote(input: { selector: string; matchCount?: number | null; unreachable?: boolean; addAnyway?: boolean }): AppendNote {
  const kind = classify(input.selector);
  if (kind === "ref") return { kind: "ref" };
  // A cross-root path is content-only until a resolver exists; once it does the
  // normal CSS notes apply, so the branch is on capability, not on the text.
  if (kind === "shadow" && !resolverAvailable()) return { kind: "shadow" };
  if (input.unreachable) return { kind: "unreachable" };
  if (input.addAnyway) return { kind: "no-match" };
  if (typeof input.matchCount === "number" && input.matchCount > 1) return { kind: "multi", count: input.matchCount };
  return { kind: "none" };
}

/**
 * The textarea value after an append: always at the end, with a "\n" first
 * when the text is non-empty and does not already end in one. Never replaces.
 */
export function appendText(current: string, line: string): string {
  if (!current) return line;
  return current.endsWith("\n") ? current + line : `${current}\n${line}`;
}

// ---- capture results (S7 / S7m / S7c) and errors (S6 / S8x) ------------------

export interface CaptureData {
  path: string;
  url: string;
  marker: string;
  /** `desktop` is a screen capture (no page, no rect): edited like a file. */
  mode: "element" | "page" | "full" | "file" | "desktop";
  selector?: string;
  rect?: { x: number; y: number; width: number; height: number };
  dpr?: number;
  pixels?: { width: number; height: number };
  /** The capture tool's own words when the picture lacks a part of the page. */
  warning?: string;
  /** The captured page URL, when the capture could read it (location.href). */
  pageUrl?: string;
  /** The folder that renders pageUrl, when it is this app's own page. */
  source?: string;
  /** Set only when see re-captured an over-limit PNG as JPEG (OQ-17). */
  jpegQuality?: number;
}

/** OQ-17 caption under an S7 / S7c result; null for a normal PNG capture. */
export function jpegCaption(data: Pick<CaptureData, "jpegQuality">): string | null {
  const q = data.jpegQuality;
  return typeof q === "number" ? `Saved as JPEG (quality ${q}) to fit the size limit; fine text may look softer.` : null;
}

type Verdict =
  | { kind: "match" | "mismatch"; rect: { w: number; h: number }; dpr: number; expected: { w: number; h: number }; got: { w: number; h: number } }
  | { kind: "content" }
  | { kind: "page" };

/** Mirror of see's reconcile: expected = round(round(rect)·dpr), exact equality = MATCH. */
export function verdictOf(data: CaptureData): Verdict {
  const { rect, dpr, pixels } = data;
  if (rect && typeof dpr === "number" && pixels) {
    const expected = { w: Math.round(Math.round(rect.width) * dpr), h: Math.round(Math.round(rect.height) * dpr) };
    const got = { w: pixels.width, h: pixels.height };
    const kind = expected.w === got.w && expected.h === got.h ? "match" : "mismatch";
    return { kind, rect: { w: rect.width, h: rect.height }, dpr, expected, got };
  }
  return data.mode === "page" || data.mode === "full" ? { kind: "page" } : { kind: "content" };
}

/** S8a's title, shared by the scan/capture box and the tab alert (dedupe key). */
export const BROWSER_UNREACHABLE_TITLE = "Can't reach the browser.";

/** T5: the captured tab is gone; T10: it is open but behind another tab. */
type ErrorState = "T5" | "T10" | "S6" | "S8a" | "S8b" | "S8c" | "S8d" | "S8d-full" | "S8e" | "S8f";

/**
 * S11: the scan's page reported document.visibilityState "hidden" (a background
 * tab): a gentle note, not an error. The browser may not draw such a tab, so a
 * capture of it can stall until it times out (S10).
 */
export const TAB_NOT_IN_FRONT_NOTE = "This tab isn't in front in your browser. Bring it forward before capturing: a background tab may not be drawn, and the capture can time out.";

/** S8f (S10): the browser is connected but a command ran out of time. */
const BROWSER_TIMEOUT_TITLE = "The browser didn't respond in time.";

export interface ErrorView {
  state: ErrorState;
  title: string;
  /** The verbatim error, shown under the title (never rewritten). */
  detail: string;
  /** Explanation between the title and the next step (S8d-full). */
  body?: string;
  hint?: string;
}

/** S8d-full copy (spec v3.4.1 §3b, OQ-15): a full-page scan over see's 10 MB limit. */
const S8D_FULL = {
  title: "This page is too long to scan at once.",
  body: "The full-page image would be over the 10 MB limit. Text pages usually fit up to about 15,000 px tall; pages with many images reach the limit much sooner.",
  hint: "Scroll the page in your browser to the part you need, then choose Scan visible part. Or type a selector.",
} as const;

/**
 * Capture / scan failure -> the spec state and copy, by the API's code (no
 * text parsing). `scan: "full"` marks a Scan full page (pick-capture full)
 * failure, where too-large means S8d-full rather than the generic S8d.
 */
export function errorView(code: string | undefined, error: string, selector?: string, scan?: "page" | "full"): ErrorView {
  if (code === "too-large" && scan === "full") return { state: "S8d-full", ...S8D_FULL, detail: error };
  switch (code) {
    case "not-found":
      return { state: "S6", title: error, detail: "", hint: "Scan the page again: the DOM may have changed since the snapshot." };
    case "unreachable":
      return { state: "S8a", title: BROWSER_UNREACHABLE_TITLE, detail: error, hint: "Tried use-cdp-cli connect. Open Chrome (click Allow if it asks), then retry." };
    case "timeout":
      // Not S8a: the connection is fine, so capture stays possible and Rescan is offered.
      return { state: "S8f", title: BROWSER_TIMEOUT_TITLE, detail: error, hint: "Try again (Retry or Rescan). If it keeps happening, bring the browser tab to the front first." };
    case "not-rendered":
      return { state: "S8b", title: "This element is hidden (display:none, visibility:hidden or a hidden parent), so there is nothing to capture.", detail: error };
    case "zero-size":
      return { state: "S8e", title: "This element has zero width or height, so there is nothing to capture. Try ↑ Parent.", detail: error };
    case "too-large":
      return { state: "S8d", title: "Capture failed.", detail: error };
    // The captured tab itself: nothing was read, so never "no match" or "failed".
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
 * The pinned content-only notice for the field, derived from the selector kind
 * plus the resolver capability (§3f.8): an `@ref` is always content-only; a
 * `>>>` path is content-only only while `resolverAvailable()` is false (the
 * real state today is true, so this is the unreachable capability fallback).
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

/** The kind badge label (§5), derived from the selector kind. */
export function kindBadgeLabel(selector: string): { icon: "measurable" | "content"; text: string } {
  const kind = classify(selector);
  if (kind === "ref") return { icon: "content", text: "Content only · @ref" };
  if (kind === "shadow" && !resolverAvailable()) return { icon: "content", text: "Content only · shadow" };
  return { icon: "measurable", text: "Measurable · CSS" };
}

/** The V3 live-region line (flow §5). */
export function pickedAnnouncement(selector: string, matchCount: number, unverified = false): string {
  // The "Not verified (outside the visible area)" caption, for screen readers too.
  const tail = unverified ? ", not verified." : ".";
  const kind = classify(selector);
  if (kind === "ref") return `Picked ${selector}, content only${tail}`;
  if (kind === "shadow" && !resolverAvailable()) return `Picked ${selector}, content only${tail}`;
  return `Picked ${selector}, measurable, ${matchesText(matchCount)}${tail}`;
}

/** The pick was not verified because its point lies outside the capture's viewport (full-capture picks below the fold). */
export function pickUnverified(
  result: { verified: boolean; adjusted: boolean },
  point: { x: number; y: number } | null,
  cap: Pick<CaptureMeta, "scroll" | "viewport"> | null,
): boolean {
  return !result.verified && !result.adjusted && !!point && !!cap && outsideViewport(cap, point);
}

// ---- Element list (spec v3.5.2 §3c, OQ-13) ------------------------------------

const INTERACTIVE_ROLES = new Set(["link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "slider", "spinbutton", "switch", "tab", "menuitem", "option"]);
const LANDMARK_ROLES = new Set(["banner", "navigation", "main", "contentinfo", "complementary", "form", "region", "search"]);

/** Landmarks and headings are drawn as group rows (pickable, one indent step after them). */
const isGroupRole = (role: string) => role === "heading" || LANDMARK_ROLES.has(role);

/** Default filter: interactive roles, data-testid, stable #id, headings, landmarks. */
export function isInteresting(n: PickNode): boolean {
  return INTERACTIVE_ROLES.has(n[7]) || isGroupRole(n[7]) || (n[9] & (NODE_FLAG_TESTID | NODE_FLAG_STABLE_ID)) !== 0;
}

/** `heading 2` for an h2 (the API sends role "heading"; the level comes from the tag). */
export function roleLabel(n: PickNode): string {
  const role = n[7];
  const level = /^h([1-6])$/.exec(n[6]);
  return role === "heading" && level ? `heading ${level[1]}` : role;
}

export const NO_NAME = "(no name)";

/** "Within the viewport rect at capture time" (§3c): the rect intersects [scroll, viewport]. */
export function inViewAtCapture(n: PickNode, cap: Pick<CaptureMeta, "scroll" | "viewport">): boolean {
  const [, x, y, w, h] = n;
  const { x: sx, y: sy } = cap.scroll;
  return x < sx + cap.viewport.w && x + w > sx && y < sy + cap.viewport.h && y + h > sy;
}

const LIST_CAP = 2000;
type ListSection = "view" | "rest";
export type ListItem =
  | { kind: "section"; section: ListSection; label: string }
  | { kind: "option"; i: number; node: PickNode; group: boolean; indent: boolean; section: ListSection | null; name: string };

export const SECTION_LABEL: Record<ListSection, string> = { view: "In view when captured", rest: "Rest of the page" };

export interface ListModel {
  items: ListItem[];
  /** Option rows only, in order (what the keyboard walks). */
  options: Extract<ListItem, { kind: "option" }>[];
  /** Matching rows before the cap. */
  total: number;
  capped: boolean;
}

const fmt = (n: number) => n.toLocaleString("en-US");

/**
 * The rows the list shows (§3c): filter (interesting or all), DOM order, the
 * page capture shows in-view rows only, the full capture splits into
 * In view / Rest. The 2,000 cap counts after the filter and fills In view first.
 */
export function buildList(nodes: readonly PickNode[], cap: CaptureMeta, showAll: boolean, limit = LIST_CAP, query?: string): ListModel {
  const terms = queryTerms(query);
  const kept0 = showAll ? nodes : nodes.filter(isInteresting);
  // §3j.2: filter after the interesting filter and before the viewport split.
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
    // §3j.3: a header is emitted only once one of its rows survives - group rows
    // are rows too, so a header can survive on its own match with no children.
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

/** The cap notice (final copy, §3c). */
export function listCapNotice(model: Pick<ListModel, "total" | "options">, showAll: boolean): string {
  return showAll
    ? `Showing the first ${fmt(model.options.length)} of ${fmt(model.total)} elements. Turn off Show all, type a selector, or pick on the page, to reach the rest.`
    : `Showing the first ${fmt(model.options.length)} of ${fmt(model.total)} matching elements. Type a selector, or pick on the page, to reach the rest.`;
}

/** Empty states (§3c): nothing interesting in view (page capture) or on the page (full). */
export function listEmptyText(mode: "page" | "full"): string {
  return mode === "full"
    ? "No buttons, links, fields, headings or landmarks on this page."
    : "No buttons, links, fields, headings or landmarks in the visible part of the page.";
}

/** Live region, once per load: the cap notice when capped, else "N elements listed." */
export function listAnnouncement(model: Pick<ListModel, "total" | "options" | "capped">, showAll: boolean): string {
  if (model.capped) return listCapNotice(model, showAll);
  const n = model.options.length;
  return `${fmt(n)} element${n === 1 ? "" : "s"} listed.`;
}

/** §3j.2: the query normalised to terms - trim, collapse whitespace, lowercase, drop empties. */
export function queryTerms(query: string | undefined): string[] {
  return (query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * §3j.2: searchable text for a node - the option's accessible-name parts
 * (role label, name, section suffix, group) plus the tag. Never the selector
 * or the element id. Multi-term is AND, each term a substring anywhere.
 */
export function matchesQuery(n: PickNode, terms: readonly string[]): boolean {
  if (!terms.length) return true;
  const text = `${roleLabel(n)}, ${n[8] || NO_NAME} ${n[6]}`.toLowerCase();
  return terms.every((t) => text.includes(t));
}

/** Option name: `<role>, <name>` [+ `, in view` | `, below the visible part` in full mode] [+ `, group`]. */
export function optionName(item: Extract<ListItem, { kind: "option" }>): string {
  const where = item.section === "view" ? ", in view" : item.section === "rest" ? ", below the visible part" : "";
  return `${roleLabel(item.node)}, ${item.name}${where}${item.group ? ", group" : ""}`;
}

/** APG type-ahead: the next option whose name starts with `typed`, wrapping; a repeated single key cycles. */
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
 * The pick request for a list row (§3c, verify-only): an in-view row sends the
 * centre of its visible part as the point; an off-view row sends no point.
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
 * OQ-9 stage 1: the picked element is a shadow host with an open root, so a
 * pick aimed inside its shadow content landed here instead. Informational
 * only: the host pick is legitimate when aimed AT the host, and the pick is
 * kept either way. Placeholder copy (WANDA may refine).
 */
export const SHADOW_HOST_CAPTION = "This is a shadow host — elements inside its shadow root are not selectable.";

/** The shadow-host caption for a pick, or null (the API only sets shadowHost for open roots). */
export function shadowHostCaption(result: { shadowHost?: true }): string | null {
  return result.shadowHost ? SHADOW_HOST_CAPTION : null;
}

/** The list card caption: covered when a point was sent and not verified; outside when none was sent. */
export function listPickCaption(verified: boolean, sentPoint: boolean): string | null {
  if (verified) return null;
  return sentPoint ? NOT_VERIFIED_COVERED : NOT_VERIFIED_OUTSIDE;
}

// ---- Element list preview (spec v3.7.1 §3d, OQ-18) ----------------------------

/** CSS px of context on every side, the smallest context box, and the upscale cap. */
const PREVIEW_CONTEXT = 24;
const PREVIEW_MIN = { w: 160, h: 100 } as const;
const PREVIEW_MAX_SCALE = 2;
/** The crop box: the 264px dialog pane (256×160 inside) and the 120px sheet strip (112 tall inside). */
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
      /** Pane px per image px, and the image's offset: `translate(tx, ty) scale(scale)` from the top-left. */
      scale: number;
      tx: number;
      ty: number;
      /** The element's visible part in pane px (the locked-box outline). */
      box: { left: number; top: number; width: number; height: number };
      /** Sides where the element continues past the captured image (drawn dashed). */
      clipped: { top: boolean; right: boolean; bottom: boolean; left: boolean };
    };

/**
 * The context crop for one row (§3d): the element's part inside the image plus
 * 24 CSS px around it, at least 160×100 CSS px, fitted to the pane box and
 * never upscaled past 2×; centred on the element. Same maths as the pick box.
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

/** Full-capture location strip (§3d): % of the document height for the element tick and the original viewport box. */
export function locationStrip(r: { y: number; h: number }, cap: Pick<CaptureMeta, "scroll" | "viewport" | "doc">) {
  const H = Math.max(1, cap.doc.h);
  const pct = (v: number) => Math.min(100, Math.max(0, (v / H) * 100));
  return { tick: pct(r.y + r.h / 2), viewport: { top: pct(cap.scroll.y), height: pct(cap.scroll.y + cap.viewport.h) - pct(cap.scroll.y) } };
}

// ---- Context image (spec v3.11.1 §1b, OQ-20) -----------------------------------

/** Long edge of the context image, drawn at 1× CSS px. */
export const CONTEXT_MAX_EDGE = 1600;
const CONTEXT_LABEL_MAX = 40;
export const CONTEXT_ATTACH_FAILED = "Couldn't attach the screenshot; the selector was added.";
/** Shown before Add; CONTEXT_MISSING confirms it after (screen readers only: the picker is closed by then). */
export const CONTEXT_WILL_SKIP = "Your selection is not in this picture: the selector will be added without a screenshot.";
export const CONTEXT_MISSING = "The selector was added without a screenshot: this part of the page is not in the picture.";
/** The same two for a selector that the scan cannot place: an @ref, no browser, or a page that changed since. */
export const CONTEXT_WILL_SKIP_UNPLACED = "This selector's place in the picture is not known: it will be added without a screenshot.";
export const CONTEXT_MISSING_UNPLACED = "The selector was added without a screenshot: its place in the picture is not known.";

type CssRect = { x: number; y: number; w: number; h: number };

export interface ContextPlan {
  /** Source rect in capture image px. */
  src: CssRect;
  /** Output canvas size in px. */
  out: { w: number; h: number };
  /** The element's box in output px, or null when the picture does not show it. */
  box: { left: number; top: number; width: number; height: number } | null;
  label: string | null;
  /** The whole page, the part around the element, a part of the element, or null: not the element. */
  shows: "page" | "around" | "part" | null;
}

/** The selector as the image label: at most 40 chars, the last one an ellipsis when cut. */
export function contextLabel(selector: string): string {
  const s = selector.trim();
  return s.length > CONTEXT_LABEL_MAX ? `${s.slice(0, CONTEXT_LABEL_MAX - 1)}…` : s;
}

const clampTo = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max));

/**
 * The window of the capture the agent sees (§1b table), in doc CSS px. Page
 * capture: the viewport it holds. Full capture: a viewport-sized window,
 * centred on the element (aligned to its start when it is larger than the grown
 * window). Sideways it stays where the page was, if the element is wholly there.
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
 * A typed selector's element, as the picture shows it: where the scan had it.
 * `row` is the page's own word for which row of this scan it is. Without that
 * (a page loaded again since), its position of just now counts, but only if the
 * scan has an element there (1px for rounding).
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
 * What to draw for one append: `target` is the element's place in the picture
 * and its selector. A capture tool may have left a part of the page out, so the
 * plan says what the picture really shows. Output is 1× CSS px, scaled down only to
 * keep the long edge within CONTEXT_MAX_EDGE.
 */
export function contextPlan(cap: CaptureMeta, image: { w: number; h: number }, target: { rect: CssRect; selector: string }): ContextPlan {
  const win = contextWindow(cap, target.rect);
  const k = Math.min(1, CONTEXT_MAX_EDGE / Math.max(win.w, win.h));
  const s = docRectToImage(win, cap);
  const src = { x: Math.max(0, s.x), y: Math.max(0, s.y), w: Math.min(s.w, image.w - Math.max(0, s.x)), h: Math.min(s.h, image.h - Math.max(0, s.y)) };
  const out = { w: Math.max(1, Math.round((src.w / cap.dpr) * k)), h: Math.max(1, Math.round((src.h / cap.dpr) * k)) };
  const r = target.rect;
  // The part of the page that is really drawn, in doc CSS px.
  const right = win.x + src.w / cap.dpr;
  const bottom = win.y + src.h / cap.dpr;
  const visible = r.w > 0 && r.h > 0 && r.x < right && r.x + r.w > win.x && r.y < bottom && r.y + r.h > win.y;
  if (!visible) return { src, out, box: null, label: null, shows: null };
  const box = { left: (r.x - win.x) * k, top: (r.y - win.y) * k, width: r.w * k, height: r.h * k };
  // 1px: sizes are rounded, positions may not be.
  const whole = r.x >= win.x - 1 && r.y >= win.y - 1 && r.x + r.w <= right + 1 && r.y + r.h <= bottom + 1;
  const allOfPage = win.x <= 0 && win.y <= 0 && right >= cap.doc.w - 1 && bottom >= cap.doc.h - 1;
  return { src, out, box, label: contextLabel(target.selector), shows: !whole ? "part" : allOfPage ? "page" : "around" };
}

/** Which side of the mobile rail still hides content (§3g, mobile toolbar §4a). */
export type RailOverflow = "none" | "start" | "end" | "both";

/**
 * The edge fades on the <1024px action rail, from the measured box alone: a fade
 * that lies ("there is more" when there is not) is worse than no fade. The value
 * names the side that has content the user has not reached yet, so `end` shows at
 * `scrollLeft === 0` and `start` shows at the end of the scroll.
 * 1px tolerance for fractional layout widths (as shouldFade in SwitcherStrip).
 */
export function railOverflow(scrollWidth: number, clientWidth: number, scrollLeft: number): RailOverflow {
  if (!(clientWidth > 0) || scrollWidth <= clientWidth + 1) return "none";
  const ahead = scrollLeft + clientWidth < scrollWidth - 1;
  const behind = scrollLeft > 1;
  return ahead && behind ? "both" : ahead ? "end" : behind ? "start" : "none";
}

// ---- browser tab selector (selector-picker-tab-selector.md §3-§4) -----------

/**
 * The tab the next scan goes to: a pin only when its index is still in the freshly
 * read list, else the focused row. After a browser reconnect / tab close the
 * list can shrink while `tabPin` still holds an old index (T26), so using an
 * unvalidated pin would label e.g. "tab 2 of 1".
 */
export function tabChipRow(rows: readonly TabRow[], selected: TabPin | null): TabRow | null {
  const pinned = selected ? rows.find((r) => r.index === selected.index) ?? null : null;
  return pinned ?? rows.find((r) => r.focused) ?? null;
}

/**
 * §7: the trigger's accessible name states the index and the total, even when
 * the chip is just `2 ▾`. No total for a captured tab that is not in the list
 * (closed since, or the list not read): never "tab 5 of 3".
 */
export function tabChipLabel(rows: readonly TabRow[], row: TabRow | null): string {
  if (!row) return "Browser tab";
  return `Browser tab: tab ${row.index}${rows.includes(row) ? ` of ${rows.length}` : ""}`;
}

/** The visible chip: `Tab 2` in the dialog, the bare index on the sheet (§2a/§2b). */
export function tabChipText(row: TabRow | null, desktop: boolean): string {
  if (!row) return desktop ? "Tab" : "";
  return desktop ? `Tab ${row.index}` : String(row.index);
}

/** The row the current capture came from, by URL equality (the only tab identity the capture carries, §0). */
export function capturedTabIndex(rows: readonly TabRow[], captureUrl: string | null | undefined, focusedUrl: string | null): number | null {
  if (!captureUrl) return null;
  // Only the focused tab has a known URL today; compare when the capture matches it.
  if (focusedUrl && captureUrl === focusedUrl) return rows.find((r) => r.focused)?.index ?? null;
  return null;
}

/** §4 T4: the stale-capture banner sentence. */
export function staleTabBanner(captureTab: number | null, captureFragment: string | null, nowTab: number | null): string {
  const from = captureTab === null ? "the previous tab" : `tab ${captureTab}${captureFragment ? ` (${captureFragment})` : ""}`;
  return `This capture is from ${from}. You're now on ${nowTab === null ? "another tab" : `tab ${nowTab}`}.`;
}

/** §4 T5/T6 copy, shared because both mean "the pin can't be trusted any more". */
export const TAB_GONE_TEXT = "That tab is gone or changed. Pick a tab again.";
/** What follows "Tab 5 is not in front, so this can't be checked." */
const TAB_BRING_BACK_HINT = "Rescan to bring it back.";
/** §4 T1. */
export const TABS_EMPTY_TEXT = "No open tabs. Open a page in your browser, then Rescan.";
/** §4 T9. */
export const TAB_SWITCH_FAILED_TEXT = "Couldn't switch tabs.";
/** §4 footer, honest about select-page moving the real browser focus (§1d). */
export const TAB_SWITCH_SIDE_EFFECT = "Choosing a tab brings it to the front in your browser.";

/**
 * §4 T6: the route refuses a pin whose page id has no page (nested
 * `Error: No page found` under outer success). The verbatim detail is appended
 * in muted text by the caller (the house rule, P2/S8a).
 */
export function tabErrorView(code: string | undefined, error: string): { title: string; detail: string } {
  if (code === "tab-gone" || code === "no-page") return { title: TAB_GONE_TEXT, detail: code === "no-page" ? error : "" };
  if (code === "switch-failed") return { title: TAB_SWITCH_FAILED_TEXT, detail: error };
  if (code === "unreachable") return { title: BROWSER_UNREACHABLE_TITLE, detail: error };
  return { title: "Capture failed.", detail: error };
}

/** §7 select announcement. */
export function tabSelectedAnnouncement(row: TabRow): string {
  return `Tab ${row.index} selected: ${row.titleFragment}.`;
}

/** §7 open announcement. */
export function tabsAnnouncement(count: number): string {
  return `${count} browser tab${count === 1 ? "" : "s"}.`;
}

// ---- the Edit chip (§3h): captures go to the editor instead of a result

/**
 * The sticky "Edit" checkbox that leads the Capture group: when it is on, a
 * successful capture opens the editor instead of only the result card. It is a
 * toggle of intent, not a state of the capture, so it never reflects a result.
 */
export function editChip(checked: boolean): { id: "editCapture"; label: string; checkbox: true; checked: boolean } {
  return { id: "editCapture", label: "Edit", checkbox: true, checked };
}
