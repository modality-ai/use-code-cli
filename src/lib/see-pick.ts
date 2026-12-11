/**
 * Browser side of the selector picker (phrase-14 spec §9, flow §7): one
 * in-page script, run through `use-cdp-cli eval`, that dumps element rects
 * for the screenshot hit-test and turns a picked element into a selector.
 *
 * The page script is serialized with Function#toString, so `pickerPage` and
 * `isStableId` must stay self-contained: no imports, no outer references.
 */

/**
 * `[i, x, y, w, h, parent, tag, role, name, flags]`: document CSS px; parent =
 * DOM parent's index, -1 for the root; tag = lower-case tag name for the hover
 * label (F1); role/name/flags feed the element list (§3c).
 */
export type PickNode = [number, number, number, number, number, number, string, string, string, number];

/** `flags` bits: presence only; the ranker checks uniqueness at pick time. */
export const NODE_FLAG_TESTID = 1;
export const NODE_FLAG_STABLE_ID = 2;

export interface PageMeta {
  dpr: number;
  scroll: { x: number; y: number };
  viewport: { w: number; h: number };
  doc: { w: number; h: number };
}

interface PageDump extends PageMeta {
  nodes: PickNode[];
}

type PickKind = "testid" | "id" | "structural" | "ambiguous";

export interface PickResult {
  /** Index of the returned element in the dump (differs from the request when adjusted). */
  i: number;
  selector: string;
  kind: PickKind;
  matchCount: number;
  tag: string;
  rect: { x: number; y: number; w: number; h: number };
  /** elementFromPoint confirmed the element is on top at the point (or contains what is). */
  verified: boolean;
  /** The requested element was not on top, so the one on top was returned instead (V3a). */
  adjusted: boolean;
}

/**
 * `keep` (§3c list picks, verify-only): always return row `i`; the point only
 * verifies it, and the element on top never replaces it (no V3a).
 */
export type PickRequest = { i?: number; x?: number; y?: number; keep?: boolean };
type PageOp = { op: "dump" } | { op: "scroll" } | ({ op: "pick" } & PickRequest) | { op: "rank"; is: number[] };

/** One row of a batch rank (§3c visible rows): the ranker's selector, no verify; `miss` when i is not in the dump. */
export type RankRow = { i: number; tag: string; selector: string; kind: PickKind; matchCount: number } | { i: number; miss: true };

/**
 * Rejects ids a framework generated per render: React useId (`:r1:`, `«r1»`),
 * library prefixes (ember12, radix-…, headlessui-…, mui-12), hex hashes and
 * UUIDs, long digit runs, and short alphanumeric soup like `x7k2p9`.
 */
export function isStableId(id: string): boolean {
  if (!id || /\s/.test(id)) return false;
  if (/[:«»]/.test(id)) return false;
  if (/^(ember\d|radix-|headlessui-|mui-\d|react-select-|downshift-|rc[-_]|tippy-\d|reach-)/i.test(id)) return false;
  if (/[0-9a-f]{8,}/i.test(id) || /\d{4,}/.test(id)) return false;
  const digits = id.replace(/\D/g, "").length;
  return !(digits >= 3 && !/[-_]/.test(id));
}

/**
 * The in-page program. `win` is the page's window; `stableId` is isStableId
 * passed in by source so the serialized script needs no outer scope.
 */
export function pickerPage(win: Window, stableId: (id: string) => boolean, request: PageOp): unknown {
  const doc = win.document;
  const SKIP = new Set(["HEAD", "SCRIPT", "STYLE", "LINK", "META", "TITLE", "NOSCRIPT", "TEMPLATE"]);
  const scroll = () => ({ x: win.scrollX, y: win.scrollY });

  /** Approximate ARIA role (§3c table): explicit role first, else from the tag. */
  function roleOf(el: Element): string {
    const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = el.localName;
    const type = (el.getAttribute("type") ?? "text").toLowerCase();
    switch (tag) {
      case "a":
        return el.hasAttribute("href") ? "link" : tag;
      case "button":
      case "summary":
        return "button";
      case "input":
        if (["button", "submit", "reset"].includes(type)) return "button";
        if (["text", "email", "tel", "url", "password", ""].includes(type)) return "textbox";
        return ({ search: "searchbox", checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton" } as Record<string, string>)[type] ?? tag;
      case "select":
        return "combobox";
      case "textarea":
        return "textbox";
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
        return "heading";
      case "nav":
        return "navigation";
      case "main":
        return "main";
      case "header":
        return "banner";
      case "footer":
        return "contentinfo";
      case "aside":
        return "complementary";
      case "form":
        return "form";
      case "section":
        return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : tag;
    }
    return (el as HTMLElement).isContentEditable ? "textbox" : tag;
  }

  /**
   * Leading text of `el`, skipping the same tags as the dump (textContent would
   * pull in <style>/<script> source); stops early, since <body>'s text is the page.
   */
  function textOf(el: Element): string {
    const TEXT_BUDGET = 400;
    let out = "";
    const visit = (node: Node) => {
      for (const child of Array.from(node.childNodes)) {
        if (out.length >= TEXT_BUDGET) return;
        if (child.nodeType === 3) out += child.nodeValue ?? "";
        else if (child.nodeType === 1 && !SKIP.has((child as Element).tagName.toUpperCase())) visit(child);
      }
    };
    visit(el);
    return out;
  }

  /** aria-label || placeholder || text, whitespace collapsed, first 40 chars. */
  function nameOf(el: Element): string {
    const raw = el.getAttribute("aria-label") || el.getAttribute("placeholder") || textOf(el);
    return raw.replace(/\s+/g, " ").trim().slice(0, 40).trimEnd();
  }

  // Literal bits: the serialized script cannot see NODE_FLAG_* (asserted equal in tests).
  const flagsOf = (el: Element) =>
    (el.getAttribute("data-testid") ? 1 : 0) | (el.id && stableId(el.id) ? 2 : 0);

  /** Rendered-tree elements in DOM order (parents before children), with the dump rows. */
  function walk(withRects: boolean) {
    const els: Element[] = [];
    const nodes: (number | string)[][] = [];
    const { x: sx, y: sy } = scroll();
    const visit = (el: Element, parent: number) => {
      if (SKIP.has(el.tagName.toUpperCase())) return;
      const i = els.length;
      els.push(el);
      if (withRects) {
        const r = el.getBoundingClientRect();
        const rect = [Math.round(r.left + sx), Math.round(r.top + sy), Math.round(r.width), Math.round(r.height)];
        nodes.push([i, ...rect, parent, el.localName, roleOf(el), nameOf(el), flagsOf(el)]);
      }
      for (const child of Array.from(el.children)) visit(child, i);
    };
    visit(doc.documentElement, -1);
    return { els, nodes };
  }

  const cssEscape = (value: string) => (win as Window & { CSS: { escape(v: string): string } }).CSS.escape(value);
  const attrValue = (value: string) => `"${value.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ")}"`;
  const matches = (selector: string): Element[] | null => {
    try {
      return Array.from(doc.querySelectorAll(selector));
    } catch {
      return null;
    }
  };
  const uniqueTo = (selector: string, el: Element) => {
    const found = matches(selector);
    return found !== null && found.length === 1 && found[0] === el;
  };
  const testidSelector = (el: Element) => {
    const testid = el.getAttribute("data-testid");
    return testid ? `[data-testid=${attrValue(testid)}]` : null;
  };
  const idSelector = (el: Element) => (el.id && stableId(el.id) ? `#${cssEscape(el.id)}` : null);

  /** A selector that pins `el` on its own, used as the left end of a structural path. */
  function anchor(el: Element): string | null {
    for (const selector of [testidSelector(el), idSelector(el)]) {
      if (selector && uniqueTo(selector, el)) return selector;
    }
    const tag = el.localName;
    return tag === "html" || tag === "body" ? tag : null;
  }

  function segment(el: Element): string {
    const tag = el.localName;
    const parent = el.parentElement;
    if (!parent) return tag;
    const sameTag = Array.from(parent.children).filter((c) => c.localName === tag);
    return sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(el) + 1})` : tag;
  }

  function structural(el: Element): string {
    const parts: string[] = [];
    for (let node: Element | null = el; node; node = node.parentElement) {
      const pinned = anchor(node);
      if (pinned) {
        parts.unshift(pinned);
        break;
      }
      parts.unshift(segment(node));
    }
    return parts.join(" > ");
  }

  /** Ranker: data-testid > stable #id > structural nth-of-type > ambiguous. */
  function rank(el: Element): { selector: string; kind: string; matchCount: number } {
    const testid = testidSelector(el);
    if (testid && uniqueTo(testid, el)) return { selector: testid, kind: "testid", matchCount: 1 };
    const id = idSelector(el);
    if (id && uniqueTo(id, el)) return { selector: id, kind: "id", matchCount: 1 };
    const path = structural(el);
    if (uniqueTo(path, el)) return { selector: path, kind: "structural", matchCount: 1 };
    // Nothing pins it (e.g. inside a shadow root): offer the best candidate with its real count.
    const selector = testid ?? id ?? path;
    return { selector, kind: "ambiguous", matchCount: matches(selector)?.length ?? 0 };
  }

  function pick(req: PickRequest) {
    const { els } = walk(false);
    const requested = Number.isInteger(req.i) ? (els[req.i as number] ?? null) : null;
    let el = requested;
    let verified = false;
    if (typeof req.x === "number" && typeof req.y === "number") {
      const vx = req.x - win.scrollX;
      const vy = req.y - win.scrollY;
      const inView = vx >= 0 && vy >= 0 && vx < win.innerWidth && vy < win.innerHeight;
      const top = inView ? doc.elementFromPoint(vx, vy) : null;
      // An <iframe>, <canvas> or shadow host is itself in the dump, so a click on
      // one picks that element (elementFromPoint does not enter frames and
      // retargets to the host). A miss (V5) is left for points with nothing there.
      if (req.keep) {
        verified = top !== null && el !== null && (el === top || el.contains(top));
      } else if (top && els.includes(top)) {
        verified = true;
        // Walking up to a parent on purpose keeps the pick: it contains what is on top.
        if (!el || !(el === top || el.contains(top))) el = top;
      }
    }
    if (!el) return { miss: true };
    const r = el.getBoundingClientRect();
    return {
      i: els.indexOf(el),
      ...rank(el),
      tag: el.localName,
      rect: { x: Math.round(r.left + win.scrollX), y: Math.round(r.top + win.scrollY), w: Math.round(r.width), h: Math.round(r.height) },
      verified,
      adjusted: requested !== null && el !== requested,
    };
  }

  /** Selectors for many dump rows in one eval; the list shows them, so nothing is verified. */
  function rankRows(is: number[]) {
    const { els } = walk(false);
    return is.map((i) => {
      const el = els[i];
      return el ? { i, tag: el.localName, ...rank(el) } : { i, miss: true };
    });
  }

  try {
    if (request.op === "scroll") return scroll();
    if (request.op === "pick") return pick(request);
    if (request.op === "rank") return rankRows(request.is);
    const root = doc.documentElement;
    return {
      dpr: win.devicePixelRatio,
      scroll: scroll(),
      viewport: { w: win.innerWidth, h: win.innerHeight },
      doc: { w: root.scrollWidth, h: root.scrollHeight },
      nodes: walk(true).nodes,
    };
  } catch (err) {
    return { pageError: String(err) };
  }
}

/**
 * The `use-cdp-cli eval` source for one request. eval evaluates `(${script})`
 * and calls the result, so the script must be a function expression: an IIFE
 * would hand back its value and fail with "fn is not a function".
 */
export function pageScript(request: PageOp): string {
  return `() => (${pickerPage.toString()})(window, ${isStableId.toString()}, ${JSON.stringify(request)})`;
}

const CDP_BIN = "use-cdp-cli";

/** Raw output of one use-cdp-cli call; injectable so tests never touch a browser. */
export type CdpRunner = (args: string[]) => Promise<{ stdout: string; stderr: string }>;

export const defaultCdpRunner: CdpRunner = async (args) => {
  // env: the current PATH; without it Bun resolves the binary on the PATH it started with.
  const proc = Bun.spawn([CDP_BIN, ...args, "--json"], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: process.env });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  return { stdout, stderr };
};

/** `unreachable` covers a missing CLI, no connected browser and any other cdp failure. */
type CdpErrorCode = "unreachable" | "invalid-selector";
type CdpOutcome<T> = { success: true; value: T } | { success: false; error: string; code: CdpErrorCode };
const unreachable = (error: string) => ({ success: false as const, error, code: "unreachable" as const });

/** Run one use-cdp-cli command and return its `result`, or its error verbatim. */
async function cdpResult(run: CdpRunner, args: string[]): Promise<CdpOutcome<unknown>> {
  let out: { stdout: string; stderr: string };
  try {
    out = await run(args);
  } catch {
    return unreachable(`${CDP_BIN} not found on PATH.`);
  }
  try {
    const parsed = JSON.parse(out.stdout) as { success?: boolean; result?: unknown; error?: unknown };
    if (parsed.success) return { success: true, value: parsed.result };
    return unreachable(typeof parsed.error === "string" ? parsed.error : `${CDP_BIN} ${args[0]} failed`);
  } catch {
    return unreachable((out.stderr || out.stdout).trim() || `${CDP_BIN} ${args[0]} produced no JSON output`);
  }
}

/** use-cdp-cli eval wraps the value as "…returned:\n```json\n<value>\n```"; a thrown error comes back as "Error: …". */
const EVAL_VALUE = /```json\n([\s\S]*)\n```/;

/** Evaluate a picker request in the connected page. */
export async function evalInPage<T>(run: CdpRunner, request: PageOp): Promise<CdpOutcome<T>> {
  const result = await cdpResult(run, ["eval", pageScript(request)]);
  if (!result.success) return result;
  const text = typeof result.value === "string" ? result.value : "";
  const match = EVAL_VALUE.exec(text);
  if (!match) return unreachable(text.trim() || `${CDP_BIN} eval returned no value`);
  let value: unknown;
  try {
    value = JSON.parse(match[1] ?? "");
  } catch {
    return unreachable(`${CDP_BIN} eval returned unreadable JSON`);
  }
  if (value && typeof value === "object" && "pageError" in value) {
    return unreachable(String((value as { pageError: unknown }).pageError));
  }
  return { success: true, value: value as T };
}

/** `use-cdp-cli get count <selector>`: how many elements a CSS selector matches. */
export async function countMatches(run: CdpRunner, selector: string): Promise<CdpOutcome<number>> {
  const result = await cdpResult(run, ["get", "count", selector]);
  if (!result.success) return result;
  const count = (result.value as { count?: unknown } | null)?.count;
  if (typeof count === "number") return { success: true, value: count };
  // An invalid selector comes back as a nested tool result whose text holds the SyntaxError.
  const detail = JSON.stringify(result.value) ?? "";
  const syntax = /SyntaxError: ([^"\\]*)/.exec(detail);
  if (syntax) return { success: false, error: `Invalid selector "${selector}": ${(syntax[1] ?? "").trim()}`, code: "invalid-selector" };
  return unreachable(`${CDP_BIN} get count returned no count`);
}

/** What the picker needs from `see`: its JSON-mode result (same code path as `see --json`). */
export type SeeRunner = (args: { full?: boolean; selector?: string }) => Promise<
  | { success: true; data: { path: string; url: string; marker: string } & Record<string, unknown> }
  | { success: false; message: string; code: string }
>;

export interface PickCapture {
  capture: PageMeta & {
    path: string;
    url: string;
    marker: string;
    mode: "page" | "full";
    capturedAt: string;
    /** Set only when see re-captured an over-limit PNG as JPEG. */
    jpegQuality?: number;
  };
  nodes: PickNode[];
  /** Scroll read right after the screenshot; differs from capture.scroll when the page moved (V4). */
  scrollAfter: { x: number; y: number };
}

type PickCaptureOutcome = { success: true; data: PickCapture } | { success: false; error: string; code: string };

/**
 * V1: dump meta + rects, take the screenshot through `see`, then read the
 * scroll again. The dump runs first so the screenshot is the newer of the
 * two; a scroll change between them marks the pick data stale.
 */
export async function pickCapture(mode: "page" | "full", run: CdpRunner, see: SeeRunner): Promise<PickCaptureOutcome> {
  const dump = await evalInPage<PageDump>(run, { op: "dump" });
  if (!dump.success) return dump;
  const shot = await see({ full: mode === "full" });
  if (!shot.success) return { success: false, error: shot.message, code: shot.code };
  const after = await evalInPage<{ x: number; y: number }>(run, { op: "scroll" });
  if (!after.success) return after;
  const { nodes, ...meta } = dump.value;
  const { path, url, marker, jpegQuality } = shot.data;
  const quality = typeof jpegQuality === "number" ? { jpegQuality } : {};
  return {
    success: true,
    data: { capture: { path, url, marker, mode, ...quality, ...meta, capturedAt: new Date().toISOString() }, nodes, scrollAfter: after.value },
  };
}

type PickOutcome = { success: true; data: PickResult } | { success: false; error: string; code: CdpErrorCode | "miss" };

/** V5 copy for a point with no element (iframe/canvas/shadow DOM areas). */
const PICK_MISS = "Can't identify an element here. Try typing a selector.";

/** §3c: selectors for the visible list rows, one eval for the whole batch. */
export async function rankElements(run: CdpRunner, is: number[]): Promise<{ success: true; data: { rows: RankRow[] } } | { success: false; error: string; code: CdpErrorCode }> {
  const result = await evalInPage<RankRow[]>(run, { op: "rank", is });
  if (!result.success) return result;
  return { success: true, data: { rows: result.value } };
}

/** V3: verify the picked element with elementFromPoint, then rank a selector for it. */
export async function pickElement(run: CdpRunner, request: PickRequest): Promise<PickOutcome> {
  const result = await evalInPage<PickResult | { miss: true }>(run, { op: "pick", ...request });
  if (!result.success) return result;
  if ("miss" in result.value) return { success: false, error: PICK_MISS, code: "miss" };
  return { success: true, data: result.value };
}
