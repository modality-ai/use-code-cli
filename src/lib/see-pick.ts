import { CDP_ABORTED_STDERR, CDP_BIN, runCdpCli } from "./cdp-cli";

/**
 * Browser side of the selector picker (phrase-14 spec §9, flow §7): one
 * in-page script, run through `use-cdp-cli eval`, that dumps element rects
 * for the screenshot hit-test and turns a picked element into a selector.
 *
 * The page script is serialized with Function#toString, so `pickerPage` and
 * `isStableId` must stay self-contained: no imports, no outer references.
 */

/**
 * `[i, x, y, w, h, parent, tag, role, name, flags, root]`: document CSS px;
 * parent = DOM parent's index, -1 for the root; tag = lower-case tag name for
 * the hover label (F1); role/name/flags feed the element list (§3c); root =
 * the shadow-root index the node belongs to, -1 for the light DOM (§3f.3).
 */
export type PickNode = [number, number, number, number, number, number, string, string, string, number, number];

/** `flags` bits: presence only; the ranker checks uniqueness at pick time. */
export const NODE_FLAG_TESTID = 1;
export const NODE_FLAG_STABLE_ID = 2;

export interface PageMeta {
  dpr: number;
  scroll: { x: number; y: number };
  viewport: { w: number; h: number };
  doc: { w: number; h: number };
  /** Captured page URL (location.href) at dump time; optional for older fixtures. */
  pageUrl?: string;
  /**
   * S10: set (true) only when the page reported document.visibilityState
   * "hidden" at dump time: a background tab. Chrome may not draw it, so a
   * screenshot of it can stall until use-cdp-cli times out.
   */
  hidden?: true;
  /** Names this scan: a later lookup can say which of its rows an element is (see ScanRow). */
  scanId?: string;
}

/**
 * Which row of which scan an element is, asked of the page itself: the scan
 * leaves its elements there. Its place on the page is no proof, as a changed
 * page width moves or resizes everything. `i` is null when the scan did not
 * have this element, or had other text in it.
 */
export interface ScanRow {
  scan: string;
  i: number | null;
}

interface PageDump extends PageMeta {
  nodes: PickNode[];
}

type PickKind = "testid" | "id" | "structural" | "ambiguous";

/** The cross-root separator (§3f.2 A): not valid CSS, so it never collides with a real selector. */
export const SHADOW_SEP = ">>>";

/** Split a cross-root selector into its per-root parts (`a >>> b >>> c` -> [a, b, c]). */
export function shadowParts(selector: string): string[] {
  return selector.split(SHADOW_SEP).map((part) => part.trim());
}

/** True when the selector crosses at least one shadow boundary. */
export function isShadowSelector(selector: string): boolean {
  return selector.includes(SHADOW_SEP);
}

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
  /**
   * The picked element is a shadow host with an OPEN root: a pick aimed inside
   * its shadow content is retargeted here, and the picker captions that
   * honestly (OQ-9 stage 1). Absent otherwise; closed roots read shadowRoot
   * null, so they are not flagged (documented detection boundary).
   */
  shadowHost?: true;
  /**
   * The selector that actually gets appended: today the `>>>` display path for
   * a shadow pick (the root-aware resolver is available), so it equals
   * `shadowSelector`. Absent for a light-DOM pick, where the ranked `selector`
   * is appended directly. The UI derives its badge and comments from this
   * field's kind, never from the display text.
   */
  appendSelector?: string;
  /** Display selector shown for a shadow pick (`host >>> inner`); the CSS `selector` stays for measurement. */
  shadowSelector?: string;
  /**
   * Captured-page request context for the picked element (OQ-26): nearest
   * ancestor form => its method + action target; anchor => GET + href. Absent
   * when neither applies (never guessed from the element's tag).
   */
  pageRequest?: { method: string; target: string };
}

/**
 * `keep` (§3c list picks, verify-only): always return row `i`; the point only
 * verifies it, and the element on top never replaces it (no V3a).
 */
export type PickRequest = { i?: number; x?: number; y?: number; keep?: boolean };
type PageOp = { op: "dump" } | { op: "scroll" } | ({ op: "pick" } & PickRequest) | { op: "rank"; is: number[] };

/**
 * One row of a batch rank (§3c visible rows): the ranker's selector, no verify;
 * `miss` when i is not in the dump. `shadowSelector` is the cross-root display
 * path for a row inside an open shadow root (§3f).
 */
export type RankRow =
  | { i: number; tag: string; selector: string; kind: PickKind; matchCount: number; shadowSelector?: string }
  | { i: number; miss: true };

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
  const viewport = () => ({ w: win.innerWidth, h: win.innerHeight });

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

  /**
   * Rendered-tree elements in DOM order (parents before children), with the
   * dump rows. The walk is the composed tree (§3f.1): an element's light
   * children, then its OPEN shadow root's children, the host being their
   * parent index. roots[r] is the ShadowRoot of root index r (index 0 = the
   * document); every row carries its root index so the ranker can query the
   * tree the node actually lives in.
   */
  function walk(withRects: boolean) {
    const els: Element[] = [];
    const nodes: (number | string)[][] = [];
    // Shadow roots by root index; -1 (the document) is not in the list (§3f.3).
    const roots: ShadowRoot[] = [];
    const elsRoot: number[] = [];
    const { x: sx, y: sy } = scroll();
    const visit = (el: Element, parent: number, root: number) => {
      if (SKIP.has(el.tagName.toUpperCase())) return;
      const i = els.length;
      els.push(el);
      elsRoot.push(root);
      if (withRects) {
        const r = el.getBoundingClientRect();
        const rect = [Math.round(r.left + sx), Math.round(r.top + sy), Math.round(r.width), Math.round(r.height)];
        nodes.push([i, ...rect, parent, el.localName, roleOf(el), nameOf(el), flagsOf(el), root]);
      }
      for (const child of Array.from(el.children)) visit(child, i, root);
      // Closed roots read null, so they are skipped: the honest host row only.
      const shadow = el.shadowRoot;
      if (shadow) {
        roots.push(shadow);
        const inner = roots.length - 1;
        for (const child of Array.from(shadow.children)) visit(child, i, inner);
      }
    };
    visit(doc.documentElement, -1, -1);
    const rootOf = (root: number): Document | ShadowRoot => (root < 0 ? doc : (roots[root] ?? doc));
    return { els, nodes, roots, elsRoot, rootOf };
  }

  const cssEscape = (value: string) => (win as Window & { CSS: { escape(v: string): string } }).CSS.escape(value);
  const attrValue = (value: string) => `"${value.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ")}"`;
  /**
   * Query one tree (the document or a shadow root). A plain selector never
   * pierces a shadow boundary, which is exactly why ranking is per-root (§3f.1).
   */
  const matchesIn = (root: Document | ShadowRoot, selector: string): Element[] | null => {
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch {
      return null;
    }
  };
  const uniqueTo = (root: Document | ShadowRoot, selector: string, el: Element) => {
    const found = matchesIn(root, selector);
    return found !== null && found.length === 1 && found[0] === el;
  };
  const testidSelector = (el: Element) => {
    const testid = el.getAttribute("data-testid");
    return testid ? `[data-testid=${attrValue(testid)}]` : null;
  };
  const idSelector = (el: Element) => (el.id && stableId(el.id) ? `#${cssEscape(el.id)}` : null);

  /** A selector that pins `el` in its own root, used as the left end of a structural path. */
  function anchor(root: Document | ShadowRoot, el: Element): string | null {
    for (const selector of [testidSelector(el), idSelector(el)]) {
      if (selector && uniqueTo(root, selector, el)) return selector;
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

  /** Structural path inside one root: it stops at the root's top-level element (the host is in another tree). */
  function structural(root: Document | ShadowRoot, el: Element): string {
    const parts: string[] = [];
    for (let node: Element | null = el; node; node = node.parentElement) {
      const pinned = anchor(root, node);
      if (pinned) {
        parts.unshift(pinned);
        break;
      }
      parts.unshift(segment(node));
    }
    return parts.join(" > ");
  }

  /** Ranker inside one root: data-testid > stable #id > structural nth-of-type > ambiguous. */
  function rank(el: Element, root: Document | ShadowRoot): { selector: string; kind: string; matchCount: number } {
    const testid = testidSelector(el);
    if (testid && uniqueTo(root, testid, el)) return { selector: testid, kind: "testid", matchCount: 1 };
    const id = idSelector(el);
    if (id && uniqueTo(root, id, el)) return { selector: id, kind: "id", matchCount: 1 };
    const path = structural(root, el);
    if (uniqueTo(root, path, el)) return { selector: path, kind: "structural", matchCount: 1 };
    // Nothing pins it: the structural path is the selector - it is the narrowest
    // honest one, and a shared testid/id offered here would be sent as if it
    // pinned the element and measure every match (the whole-page capture bug).
    // The testid/id stays only as a display hint on the card.
    return { selector: path, kind: "ambiguous", matchCount: matchesIn(root, testid ?? id ?? path)?.length ?? 0 };
  }

  /**
   * §3f.1 selector generation across roots: rank the node in its own root, then
   * prefix every shadow host up to the document (`host >>> inner`). The display
   * selector is readable; the CSS part alone is what a capture can measure.
   */
  function shadowRank(el: Element, rootIndex: number, roots: ShadowRoot[]): { display: string; kind: string; matchCount: number } {
    const ranked = rank(el, roots[rootIndex] ?? doc);
    const chain: string[] = [ranked.selector];
    // Walk out host by host: each root knows its host, and the host is ranked in
    // the tree that contains it (its own root, or the document).
    for (let idx = rootIndex; idx >= 0; ) {
      const shadow = roots[idx];
      const host = shadow?.host;
      if (!host) break;
      const hostRoot = host.getRootNode() as Document | ShadowRoot;
      chain.unshift(rank(host, hostRoot).selector);
      if (hostRoot === doc) break;
      const next = roots.findIndex((r) => r === hostRoot);
      if (next < 0) break;
      idx = next;
    }
    return { display: chain.join(" >>> "), kind: ranked.kind, matchCount: ranked.matchCount };
  }

  /**
   * §3f.4 hit-test resolution: elementFromPoint retargets to the shadow host, so
   * recurse into each open root with the same viewport coordinates and keep the
   * innermost element. Closed roots read shadowRoot null, so the walk honestly
   * stops at that host.
   */
  function deepHit(vx: number, vy: number): Element | null {
    let target = doc.elementFromPoint(vx, vy);
    while (target) {
      const shadow = target.shadowRoot;
      // A root without elementFromPoint (very old engines) stops at the host.
      if (!shadow || typeof shadow.elementFromPoint !== "function") break;
      const inner = shadow.elementFromPoint(vx, vy);
      if (!inner || inner === target) break;
      target = inner;
    }
    return target;
  }

  function pick(req: PickRequest) {
    const { els, roots, elsRoot, rootOf } = walk(false);
    const requested = Number.isInteger(req.i) ? (els[req.i as number] ?? null) : null;
    let el = requested;
    let verified = false;
    if (typeof req.x === "number" && typeof req.y === "number") {
      const vx = req.x - win.scrollX;
      const vy = req.y - win.scrollY;
      const inView = vx >= 0 && vy >= 0 && vx < win.innerWidth && vy < win.innerHeight;
      const top = inView ? deepHit(vx, vy) : null;
      // An <iframe> or <canvas> is itself in the dump, so a click on one picks
      // that element (elementFromPoint does not enter frames). Shadow content is
      // reached by deepHit, so `top` is the inner element when one exists.
      if (req.keep) {
        verified = top !== null && el !== null && (el === top || el.contains(top));
      } else if (top && els.includes(top)) {
        verified = true;
        // Walking up to a parent on purpose keeps the pick: it contains what is on top.
        if (!el || !(el === top || el.contains(top))) el = top;
      }
    }
    if (!el) return { miss: true };
    const i = els.indexOf(el);
    const rootIndex = elsRoot[i] ?? -1;
    const r = el.getBoundingClientRect();
    const ranked = rank(el, rootOf(rootIndex));
    const shadow = rootIndex >= 0 ? shadowRank(el, rootIndex, roots) : null;
    // OQ-26: honest request context for the picked element only (never guessed
    // from tag). Form wins when the pick is inside one (a submit button, input);
    // else an anchor gives GET + href. closest() stays within the same root.
    let pageRequest: { method: string; target: string } | undefined;
    const form = (el as HTMLElement).closest ? (el as HTMLElement).closest("form") : null;
    if (form) {
      const raw = (form.getAttribute("method") ?? "get").trim().toUpperCase();
      const method = ["GET", "POST", "DIALOG"].includes(raw) ? raw : "GET";
      pageRequest = { method, target: form.action || form.getAttribute("action") || win.location.href };
    } else {
      const a = (el as HTMLElement).closest ? (el as HTMLElement).closest("a[href]") : null;
      if (a) pageRequest = { method: "GET", target: (a as HTMLAnchorElement).href || a.getAttribute("href") || "" };
    }
    return {
      i,
      ...ranked,
      tag: el.localName,
      rect: { x: Math.round(r.left + win.scrollX), y: Math.round(r.top + win.scrollY), w: Math.round(r.width), h: Math.round(r.height) },
      verified,
      adjusted: requested !== null && el !== requested,
      // An open shadow root on a host row that was reached from outside: the user
      // may have aimed inside it, but with no inner element at the point the pick
      // is still the host. Closed roots read null, so they are never flagged.
      ...(rootIndex < 0 && el.shadowRoot ? { shadowHost: true } : {}),
      // A shadow pick shows the cross-root path; its CSS part stays `selector`.
      ...(shadow ? { shadowSelector: shadow.display, appendSelector: shadow.display } : {}),
      ...(pageRequest ? { pageRequest } : {}),
    };
  }

  /** Selectors for many dump rows in one eval; the list shows them, so nothing is verified. */
  function rankRows(is: number[]) {
    const { els, roots, elsRoot, rootOf } = walk(false);
    return is.map((i) => {
      const el = els[i];
      if (!el) return { i, miss: true };
      const rootIndex = elsRoot[i] ?? -1;
      const ranked = rank(el, rootOf(rootIndex));
      const shadow = rootIndex >= 0 ? shadowRank(el, rootIndex, roots) : null;
      return { i, tag: el.localName, ...ranked, ...(shadow ? { shadowSelector: shadow.display } : {}) };
    });
  }

  try {
    if (request.op === "scroll") return { ...scroll(), viewport: viewport() };
    if (request.op === "pick") return pick(request);
    if (request.op === "rank") return rankRows(request.is);
    const root = doc.documentElement;
    const { els, nodes } = walk(true);
    const scanId = Math.random().toString(36).slice(2);
    // Weak, so an element that leaves the page is not kept. The scripts of the
    // lookups (documentRects, shadowResolve) read this property by name.
    const rows = new WeakMap(els.map((el, i) => [el, i]));
    const rowOf = (el: Element) => {
      const i = rows.get(el);
      return { scan: scanId, i: i !== undefined && nameOf(el) === nodes[i]![8] ? i : null };
    };
    try {
      Object.defineProperty(win, "__useCodeCliScan", { value: rowOf, configurable: true });
    } catch { /* lookups then go by position */ }
    return {
      dpr: win.devicePixelRatio,
      scroll: scroll(),
      viewport: viewport(),
      doc: { w: root.scrollWidth, h: root.scrollHeight },
      pageUrl: win.location.href,
      ...(doc.visibilityState === "hidden" ? { hidden: true } : {}),
      scanId,
      nodes,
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

/**
 * One resolution of a selector path: how many elements the last segment
 * matched, its tag, and (when asked) their document CSS rects capped at
 * ADVISORY_BOX_CAP. A single-segment path resolves in the document.
 */
export type ShadowResolution =
  | { ok: true; count: number; tag: string; rects?: ShadowRect[]; first?: ScanRow }
  | { ok: false; code: ShadowErrorCode; error: string };

/** Advisory rects are capped in DOM order: a model constant so the client's `+N more` and the server agree. */
export const ADVISORY_BOX_CAP = 50;

/** A matched element's document CSS rect (getBoundingClientRect + scroll), the pick's convention. */
export interface ShadowRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type AdvisoryResolution =
  | { ok: true; count: number; tag: string; rects: ShadowRect[] }
  | { ok: false; code: ShadowErrorCode; error: string };

export type ShadowErrorCode = "invalid-selector" | "not-found";

/** The error copy for each `>>>` failure (§3f.9.2 table, binding). */
export const SHADOW_ERRORS = {
  empty: (sel: string) => `Invalid selector "${sel}": empty segment in a >>> path.`,
  invalid: (sel: string, detail: string, n: number) => `Invalid selector "${sel}": ${detail} (segment ${n}).`,
  missingHost: (segment: string) => `No element matches "${segment}": shadow host not found.`,
  ambiguousHost: (segment: string, n: number) => `Shadow host "${segment}" matches ${n} elements; use a more specific host selector.`,
  // One message for both: in the DOM a closed root and an absent root both read
  // shadowRoot === null, so the two cases are indistinguishable from outside
  // (§3f.9.2, WANDA 2026-12-11).
  noAccessibleRoot: (host: string) => `"${host}" has no accessible shadow root (it is closed or absent), so the >>> path cannot resolve.`,
} as const;

/**
 * The in-page resolver for a `>>>` path (§3f.9.2). Walks left to right: the
 * first segment in the document, then each next segment in the previous
 * element's shadow root. Every failure is honest and named: never a silent
 * fallback to the host (which would repeat OQ-9's silent wrong answer).
 * `sel` is the original path, kept verbatim in the messages.
 *
 * `rectsCap` is opt-in: a positive number collects the last segment's matches'
 * rects (document CSS px, the pick's convention) capped there, so the OQ-25
 * advisory route gets count and rects from this one walk. Omitted => no
 * `rects` key at all, so the count route's response shape is unchanged.
 */
export function shadowResolve(win: Window, sel: string, rectsCap?: number): ShadowResolution {
  const doc = win.document;
  const segments = sel.split(">>>").map((part) => part.trim());
  // 'a >>>> b' also produces an empty segment, like a trailing or leading separator.
  const empty = segments.findIndex((segment) => segment === "");
  if (empty >= 0) return { ok: false, code: "invalid-selector", error: SHADOW_ERRORS.empty(sel) };
  let elements: Element[] = [];
  for (let n = 0; n < segments.length; n++) {
    const segment = segments[n] as string;
    const last = n === segments.length - 1;
    const tree: Document | ShadowRoot = n === 0 ? doc : (elements[n - 1] as Element & { shadowRoot: ShadowRoot }).shadowRoot;
    let found: Element[];
    try {
      found = Array.from(tree.querySelectorAll(segment));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, code: "invalid-selector", error: SHADOW_ERRORS.invalid(sel, detail, n + 1) };
    }
    if (last) {
      elements[n] = found[0] as Element;
      if (typeof rectsCap === "number" && rectsCap > 0) {
        const sx = win.scrollX;
        const sy = win.scrollY;
        const rects = found.slice(0, rectsCap).map((el) => {
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + sx), y: Math.round(r.top + sy), w: Math.round(r.width), h: Math.round(r.height) };
        });
        const rowOf = (win as Window & { __useCodeCliScan?: (el: Element) => ScanRow }).__useCodeCliScan;
        return { ok: true, count: found.length, tag: found[0]?.localName ?? "", rects, ...(found[0] && rowOf && { first: rowOf(found[0]) }) };
      }
      return { ok: true, count: found.length, tag: found[0]?.localName ?? "" };
    }
    if (found.length === 0) return { ok: false, code: "not-found", error: SHADOW_ERRORS.missingHost(segment) };
    if (found.length > 1) return { ok: false, code: "invalid-selector", error: SHADOW_ERRORS.ambiguousHost(segment, found.length) };
    const host = found[0] as Element;
    // A closed root and an absent root both read null (or undefined on old engines):
    // one honest message covers both, and the host is never the answer.
    if (!host.shadowRoot) return { ok: false, code: "not-found", error: SHADOW_ERRORS.noAccessibleRoot(segment) };
    elements[n] = host;
  }
  return { ok: false, code: "invalid-selector", error: SHADOW_ERRORS.empty(sel) };
}

/** The `use-cdp-cli eval` source for one `>>>` resolution (self-contained, like pageScript). */
export function shadowScript(selector: string, rectsCap?: number): string {
  // shadowResolve closes over SHADOW_ERRORS: inline the table's SOURCE, not
  // JSON.stringify of it, because its entries are functions (stringify drops them).
  const cap = typeof rectsCap === "number" ? String(rectsCap) : "undefined";
  return `() => { const SHADOW_ERRORS = ${SHADOW_ERRORS_SRC}; return (${shadowResolve.toString()})(window, ${JSON.stringify(selector)}, ${cap}); }`;
}

/** The SHADOW_ERRORS object literal as source text, for shadowScript. */
const SHADOW_ERRORS_SRC = `{
  empty: (sel) => \`Invalid selector "\${sel}": empty segment in a >>> path.\`,
  invalid: (sel, detail, n) => \`Invalid selector "\${sel}": \${detail} (segment \${n}).\`,
  missingHost: (segment) => \`No element matches "\${segment}": shadow host not found.\`,
  ambiguousHost: (segment, n) => \`Shadow host "\${segment}" matches \${n} elements; use a more specific host selector.\`,
  noAccessibleRoot: (host) => \`"\${host}" has no accessible shadow root (it is closed or absent), so the >>> path cannot resolve.\`,
}`;

/**
 * Resolve a selector path in the connected page: the last segment's match count
 * and tag, plus (when `rectsCap` is given) their capped rects, or an honest
 * error. With no `rectsCap` the returned value keeps its old `{count, tag}`
 * shape, so the count route is unaffected.
 */
export async function resolveShadow(
  run: CdpRunner,
  selector: string,
  rectsCap?: number,
): Promise<
  | { success: true; value: { count: number; tag: string; rects?: ShadowRect[]; first?: ScanRow } }
  | { success: false; error: string; code: CdpErrorCode | "not-found" }
> {
  const result = await cdpResult(run, ["eval", shadowScript(selector, rectsCap)]);
  if (!result.success) return result;
  const text = typeof result.value === "string" ? result.value : "";
  const match = EVAL_VALUE.exec(text);
  if (!match) return unreachable(text.trim() || `${CDP_BIN} eval returned no value`);
  let value: ShadowResolution;
  try {
    value = JSON.parse(match[1] ?? "") as ShadowResolution;
  } catch {
    return unreachable(`${CDP_BIN} eval returned unreadable JSON`);
  }
  if (!value.ok) return { success: false, error: value.error, code: value.code };
  return {
    success: true,
    value: { count: value.count, tag: value.tag, ...(value.rects ? { rects: value.rects } : {}), ...(value.first && { first: value.first }) },
  };
}

/**
 * The same advisory probe for a plain (single-root) CSS selector: one in-page
 * eval over the document returning the match count and their capped rects.
 * `>>>` paths use `resolveShadow` instead, which must not pierce a boundary.
 * A CSS SyntaxError is `invalid-selector` (matching the count route).
 */
export async function resolveRects(run: CdpRunner, selector: string, cap = ADVISORY_BOX_CAP): Promise<
  | { success: true; value: { count: number; rects: ShadowRect[]; first?: ScanRow } }
  | { success: false; error: string; code: CdpErrorCode }
> {
  const result = await cdpResult(run, ["eval", rectsScript(selector, cap)]);
  if (!result.success) return result;
  const text = typeof result.value === "string" ? result.value : "";
  const match = EVAL_VALUE.exec(text);
  if (!match) return unreachable(text.trim() || `${CDP_BIN} eval returned no value`);
  let value: { count?: unknown; rects?: unknown; error?: unknown; first?: ScanRow };
  try {
    value = JSON.parse(match[1] ?? "");
  } catch {
    return unreachable(`${CDP_BIN} eval returned unreadable JSON`);
  }
  if (typeof value.error === "string") {
    return { success: false, error: `Invalid selector "${selector}": ${value.error}`, code: "invalid-selector" };
  }
  if (typeof value.count === "number" && Array.isArray(value.rects)) {
    return { success: true, value: { count: value.count, rects: value.rects as ShadowRect[], ...(value.first && { first: value.first }) } };
  }
  return unreachable(`${CDP_BIN} eval returned no count`);
}

/**
 * The document query behind `resolveRects`. It returns `{count, rects}` or
 * `{error}` for a CSS SyntaxError, mirroring the resolver's honesty (never a
 * silent zero). Serialized by `toString`, so it must stay self-contained.
 */
function documentRects(win: Window, selector: string, cap: number): { count: number; rects: ShadowRect[]; first?: ScanRow } | { error: string } {
  let found: Element[];
  try {
    found = Array.from(win.document.querySelectorAll(selector));
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  const sx = win.scrollX;
  const sy = win.scrollY;
  const rects = found.slice(0, cap).map((el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + sx), y: Math.round(r.top + sy), w: Math.round(r.width), h: Math.round(r.height) };
  });
  const rowOf = (win as Window & { __useCodeCliScan?: (el: Element) => ScanRow }).__useCodeCliScan;
  return { count: found.length, rects, ...(found[0] && rowOf && { first: rowOf(found[0]) }) };
}

/** The `use-cdp-cli eval` source for `resolveRects` (self-contained, like pageScript). */
export function rectsScript(selector: string, cap = ADVISORY_BOX_CAP): string {
  return `() => (${documentRects.toString()})(window, ${JSON.stringify(selector)}, ${cap})`;
}

/**
 * Raw output of one use-cdp-cli call; injectable so tests never touch a browser.
 * `signal` stops the call (the default runner kills the process).
 */
export type CdpRunner = (args: string[], signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>;

export const defaultCdpRunner: CdpRunner = (args, signal) => runCdpCli(args, signal ? { signal } : {});

/** The code of a step stopped because its web request was aborted (the client went away). */
export const CDP_ABORTED = "aborted";

/**
 * S7: the header naming a picker request: `<pickerId>:<kind>:<number>`. A newer
 * request with the same picker and kind supersedes the older one on the server too (see-runner
 * seeSignal), where the client's own abort may never arrive (quick tunnel).
 */
export const SEE_FLIGHT_HEADER = "x-see-flight";

/** Thrown by an abortable runner instead of starting (or finishing) a call. */
class CdpAbortedError extends Error {
  constructor() {
    super("The request was cancelled.");
    this.name = "CdpAbortedError";
  }
}

/**
 * `run`, bound to a web request's signal: once it aborts no further command
 * starts, a running one is stopped (its signal), and its output is discarded.
 * Every picker step goes through cdpResult, so a multi-step operation stops
 * at the next step and reports code "aborted" (never "unreachable", so
 * withReconnect does not retry it).
 */
export function abortableRunner(run: CdpRunner, signal: AbortSignal): CdpRunner {
  return async (args) => {
    if (signal.aborted) throw new CdpAbortedError();
    let out: { stdout: string; stderr: string };
    try {
      out = await run(args, signal);
    } catch (err) {
      // A call killed by the abort may fail any way: it is the abort, not a missing CLI.
      if (signal.aborted) throw new CdpAbortedError();
      throw err;
    }
    if (signal.aborted || (out.stderr === CDP_ABORTED_STDERR && !out.stdout)) throw new CdpAbortedError();
    return out;
  };
}

/** `unreachable` covers a missing CLI, no connected browser and any other cdp failure. */
type CdpErrorCode = "unreachable" | "invalid-selector" | typeof CDP_ABORTED | typeof CDP_TIMEOUT;

/**
 * S10: a browser command that did not finish in time: use-cdp-cli's own
 * per-command limit ("Operation timeout after 10000ms") or runCdpCli's
 * ("use-cdp-cli connect timed out after 30000 ms"). The connection is not
 * lost (a lost one is "unreachable"), so it is never reconnected or retried:
 * the same stalled page would most likely stall the retry too, doubling the
 * wait to ~20 s before the user hears anything. The picker says so at once
 * and offers Rescan.
 */
const CDP_TIMEOUT = "timeout";
/** S10: appended to a capture timeout when the page reported it was hidden. */
export const BACKGROUND_TAB_NOTE = "The page was in a background tab, which the browser may not draw: bring it to the front, then Rescan.";
/**
 * The texts that mean "ran out of time", NOT "connection lost": use-cdp-cli's
 * per-command limit, the daemon's stuck-call guard (it answers after 28 s and
 * restarts its chrome-devtools-mcp, see DAEMON_RECOVERING_NOTE), use-cdp-cli's
 * socket client giving up on the daemon, and runCdpCli's own limit.
 * "Connection timed out after 5s" / "CDP connect timed out" are connection
 * failures and stay "unreachable".
 */
const TIMEOUT_TEXTS = [
  /\bOperation timeout after \d+ ?ms\b/i,
  /\btimed out after \d+ ?s\b.*\bdaemon is recovering\b/i,
  /\bDaemon request timed out after \d+ ?s\b/i,
  /^use-cdp-cli \S+ timed out after \d+ ms$/,
];
export const isCdpTimeoutText = (text: string): boolean => TIMEOUT_TEXTS.some((re) => re.test(text));

/**
 * The daemon's guard fired: it restarted chrome-devtools-mcp, which comes back
 * with a fresh page list (tab numbers can change; its selected page resets).
 */
export const isDaemonRecoveringText = (text: string): boolean => /\bdaemon is recovering\b/i.test(text);
export const DAEMON_RECOVERING_NOTE = "The browser tool restarted after a stuck command: tab numbers may have changed. Retry in a few seconds.";
type CdpOutcome<T> = { success: true; value: T } | { success: false; error: string; code: CdpErrorCode };
/** A failed command: "timeout" when it ran out of time, else "unreachable" (S10). */
const unreachable = (error: string): { success: false; error: string; code: "unreachable" | typeof CDP_TIMEOUT } => ({
  success: false,
  error: isDaemonRecoveringText(error) ? `${error} ${DAEMON_RECOVERING_NOTE}` : error,
  code: isCdpTimeoutText(error) ? CDP_TIMEOUT : "unreachable",
});

/** Run one use-cdp-cli command and return its `result`, or its error verbatim. */
async function cdpResult(run: CdpRunner, args: string[]): Promise<CdpOutcome<unknown>> {
  let out: { stdout: string; stderr: string };
  try {
    out = await run(args);
  } catch (err) {
    if (err instanceof CdpAbortedError) return { success: false, error: err.message, code: CDP_ABORTED };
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
export type SeeRunner = (args: { full?: boolean; selector?: string; pageUrl?: boolean }) => Promise<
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
    /** The picture's real size in px, read from the file. */
    width?: number;
    height?: number;
    /** Set only when see re-captured an over-limit PNG as JPEG. */
    jpegQuality?: number;
    /** The capture tool's own words when the picture lacks a part of the page. */
    warning?: string;
    /** The source folder that renders pageUrl, when it is this app's own page (set by the web API). */
    source?: string;
  };
  nodes: PickNode[];
  /** The page was laid out or scrolled differently for the picture than for the scan: the nodes' places are not the picture's. */
  pictureDiffers?: true;
  /** Scroll read right after the screenshot; differs from capture.scroll when the page moved (V4). */
  scrollAfter: { x: number; y: number };
  /** The browser tab this capture came from (the pin, else the focused tab); absent when the list could not be read. */
  tab?: number;
  /** That tab's title text from the same list: with `tab` it names the captured page for every later request. */
  tabTitle?: string;
}

type PickCaptureOutcome = { success: true; data: PickCapture } | { success: false; error: string; code: string };

/**
 * V1: dump meta + rects, take the screenshot through `see`, then read the
 * scroll again. The dump runs first so the screenshot is the newer of the
 * two; a scroll change between them marks the pick data stale.
 *
 * `pin` (tab selector §5.3): when set, the tab list is re-read first and the
 * pin's title fragment re-verified, then Chrome is switched to that tab. A pin
 * that no longer matches refuses with `tab-gone`; a bad page id (nested
 * `Error: No page found` under outer success) refuses with `no-page`. No pin
 * captures the focused tab; its index is read best effort for `tab` only.
 */
export async function pickCapture(
  mode: "page" | "full",
  run: CdpRunner,
  see: SeeRunner,
  pin?: TabPin | null,
  /**
   * The web request's `signal` (pair it with abortableRunner(run, signal)) and
   * `discard`, which deletes a screenshot the client no longer wants. Passed in
   * by the server route: this module is also bundled for the browser, so it
   * never touches the file system itself.
   */
  abort?: { signal: AbortSignal; discard: (path: string) => void },
  /** Set by its own second try: a page that still moves is reported, not tried again. */
  again = false,
): Promise<PickCaptureOutcome> {
  const signal = abort?.signal;
  const discard = (path: string) => abort?.discard(path);
  const stopped = () => ({ success: false as const, error: "The request was cancelled.", code: CDP_ABORTED });
  // The tab the capture really comes from: the pin when one was switched to,
  // else the focused tab named by the list read here. Reported with the
  // capture so the appended command can carry `--tab N`; never invented.
  let capturedTab: TabPin | null = null;
  if (pin) {
    const failed = await bringTabToFront(run, pin);
    if (failed) return failed;
    capturedTab = pin;
  }
  // S7: with no pin, the tab list is best effort (a missing list only means
  // the tab is unknown) and independent of the dump: both read the focused
  // tab, so they run together instead of one after the other.
  const unpinnedTabs = pin ? null : listTabs(run);
  const dump = await evalInPage<PageDump>(run, { op: "dump" });
  if (unpinnedTabs) {
    const tabs = await unpinnedTabs;
    const front = tabs.success ? tabs.value.find((r) => r.focused) : undefined;
    if (front) capturedTab = { index: front.index, titleFragment: front.titleFragment };
  }
  if (!dump.success) return dump;
  // The screenshot is the one step that writes a file (the uploads copy): never
  // start it for a request that is gone, and delete it if the abort landed while
  // it ran, so an aborted capture leaves nothing behind.
  if (signal?.aborted) return stopped();
  // S7: pageUrl:false: the dump already carries the page URL, so see's own
  // lookup (one more browser call, ~0.4 s) is skipped.
  const shot = await see({ full: mode === "full", pageUrl: false });
  if (!shot.success) {
    // S10: the dump said the tab was in the background, where Chrome may not
    // draw it: the likely cause of a screenshot timeout, so say it.
    const background = shot.code === CDP_TIMEOUT && dump.value.hidden === true ? ` ${BACKGROUND_TAB_NOTE}` : "";
    return { success: false, error: shot.message + background, code: shot.code };
  }
  if (signal?.aborted) {
    discard(shot.data.path);
    return stopped();
  }
  const after = await evalInPage<{ x: number; y: number; viewport?: { w: number; h: number } }>(run, { op: "scroll" });
  if (!after.success) {
    // The scroll read stopped by the abort: the screenshot is orphaned too.
    if (after.code === CDP_ABORTED) discard(shot.data.path);
    return after;
  }
  // The browser may have been switched to another tab while this ran: then the
  // picture, or part of the data, is that tab's. Never hand it out as this one.
  if (capturedTab) {
    const tabs = await listTabs(run, false);
    const failed = !tabs.success ? tabs : focusedTabIndex(tabs.value) === capturedTab.index ? null : tabNotFront(capturedTab.index);
    if (failed) {
      discard(shot.data.path);
      return { success: false, error: failed.error, code: failed.code };
    }
  }
  const { nodes, ...meta } = dump.value;
  const { path, url, marker, jpegQuality, width, height, warning } = shot.data;
  const size = typeof width === "number" && typeof height === "number" ? { width, height } : {};
  const quality = typeof jpegQuality === "number" ? { jpegQuality } : {};
  const { viewport, ...scrollAfter } = after.value;
  const near = (px: number, css: number) => Math.abs(px - css * meta.dpr) <= meta.dpr + 1;
  // A full picture has the size of the page it shows (one that was cut says so).
  const otherSize = mode === "full" && size.width && !warning && !(near(size.width, meta.doc.w) && near(size.height, meta.doc.h));
  const scrolled = mode === "page" && (scrollAfter.x !== meta.scroll.x || scrollAfter.y !== meta.scroll.y);
  const otherWidth = viewport && viewport.w !== meta.viewport.w;
  // Taking the picture can move the page itself: Chrome hides the scrollbars for
  // it, so a page at its far edge comes back 15px further in. That picture shows
  // the page before the move (measured), but one that moved by itself may show
  // either, so take both again: from its new place the page has nothing to jump.
  if (scrolled && !otherWidth && !again) {
    discard(path);
    return pickCapture(mode, run, see, pin, abort, true);
  }
  const pictureDiffers = otherSize || scrolled || otherWidth;
  return {
    success: true,
    data: { ...(pictureDiffers && { pictureDiffers: true as const }), capture: { path, url, marker, mode, ...size, ...quality, ...(typeof warning === "string" && { warning }), ...meta, capturedAt: new Date().toISOString() }, nodes, scrollAfter, ...(capturedTab ? { tab: capturedTab.index, tabTitle: capturedTab.titleFragment } : {}) },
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

// ---- browser tab selector (selector-picker-tab-selector.md) -----------------
// `use-cdp-cli tab --json` returns ONE string, one line per tab:
//   "* 2. my/session/…\n  3. Example"
// `* ` marks Chrome's focused tab; there is no URL, id or favicon per row (D1-D3
// are upstream asks). A pin is {index, titleFragment} because the index is
// positional: closing a tab shifts every index below it (D2).

/** One tab from the `tab --json` line list. */
export interface TabRow {
  index: number;
  /** The text after `N. `: a title, or a URL path fragment. */
  titleFragment: string;
  /** Chrome's focused tab (`* ` prefix). */
  focused: boolean;
}

/** A user's tab choice: re-verified against a fresh list before every capture. */
export interface TabPin {
  index: number;
  titleFragment: string;
}

/**
 * Parse the `tab --json` result string. `* ` marks focused; `  ` is a plain row.
 * A line that is not `[* ]<n>. <text>` is skipped (a malformed line never
 * yields a half-parsed tab), and duplicate indexes keep the first.
 */
export function parseTabList(text: string): TabRow[] {
  const rows: TabRow[] = [];
  const seen = new Set<number>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!line) continue;
    const match = /^(\*)?\s*(\d+)\.\s*(.*)$/.exec(line);
    if (!match) continue;
    const index = Number(match[2]);
    if (!Number.isInteger(index) || seen.has(index)) continue;
    seen.add(index);
    rows.push({ index, titleFragment: (match[3] ?? "").trim(), focused: match[1] === "*" });
  }
  return rows;
}

/** The focused tab's index, when the list names one. */
export function focusedTabIndex(rows: readonly TabRow[]): number | null {
  return rows.find((r) => r.focused)?.index ?? null;
}

/**
 * Why a pin no longer matches a fresh list, or null when it does. A different
 * title at the same index means the index now holds another page (a closed
 * tab shifted the list): treated as gone, never captured silently. A page that
 * only renamed itself ("(1) Inbox") is still the same page: the list line ends
 * with its URL, and no other tab may show that URL.
 */
export function tabPinMismatch(pin: TabPin, rows: readonly TabRow[]): "gone" | "changed" | null {
  const row = rows.find((r) => r.index === pin.index);
  if (!row) return "gone";
  if (row.titleFragment === pin.titleFragment) return null;
  const url = lineUrl(pin.titleFragment);
  const sameUrl = url ? rows.filter((r) => lineUrl(r.titleFragment) === url) : [];
  return sameUrl.length === 1 && sameUrl[0] === row ? null : "changed";
}

/** The URL of a `Title (url)` (or bare `url`) list line, or null. */
function lineUrl(text: string): string | null {
  return /(?:^|\()([a-z][a-z0-9+.-]*:[^\s]+?)\)?$/i.exec(text)?.[1] ?? null;
}

/** The nested select_page result's failure text, or null. Outer success must never be trusted (1d). */
export function tabSwitchError(result: unknown): string | null {
  if (typeof result === "string") {
    const text = result.trim();
    // select-page --page-id 99: outer success:true, nested "Error: No page found".
    if (/^error:/i.test(text)) return text.replace(/^error:\s*/i, "").trim() || text;
    return null;
  }
  // tab <n> / tab new return a nested object with its own `result` text.
  if (result && typeof result === "object" && "result" in result) {
    const inner = (result as { result?: unknown }).result;
    if (typeof inner === "string") {
      const text = inner.trim();
      if (/^error:/i.test(text)) return text.replace(/^error:\s*/i, "").trim() || text;
    }
  }
  return null;
}

type TabOutcome<T> = { success: true; value: T } | { success: false; error: string; code: CdpErrorCode | "switch-failed" };

/**
 * `use-cdp-cli tab --json` as rows; `tab focused` is the fallback when no line
 * carries `*`. That command may select a tab itself, so a read-only check
 * passes `fallback: false` and treats "no line marked" as "not in front".
 */
export async function listTabs(run: CdpRunner, fallback = true): Promise<TabOutcome<TabRow[]>> {
  const list = await cdpResult(run, ["tab"]);
  if (!list.success) return list;
  if (typeof list.value !== "string") return unreachable(`${CDP_BIN} tab returned no list`);
  const rows = parseTabList(list.value);
  if (fallback && rows.length && !rows.some((r) => r.focused)) {
    const focused = await cdpResult(run, ["tab", "focused"]);
    const m = focused.success && typeof focused.value === "string" ? /Focused tab (\d+)/.exec(focused.value) : null;
    if (m) for (const r of rows) r.focused = r.index === Number(m[1]);
  }
  return { success: true, value: rows };
}

/**
 * Switch Chrome to `index`. select-page reports a bad id as outer success with
 * a nested `Error: No page found`, so the nested text decides, never the flag.
 * The switch moves the user's real browser focus (1d): documented in the chip.
 */
export async function selectTab(run: CdpRunner, index: number): Promise<TabOutcome<null>> {
  const result = await cdpResult(run, ["select-page", "--page-id", String(index)]);
  if (!result.success) return result;
  const error = tabSwitchError(result.value);
  if (error) return { success: false, error, code: "switch-failed" };
  return { success: true, value: null };
}

/** The code of a read refused because another tab is in front (not "no match": nothing was checked). */
export const TAB_NOT_FRONT = "tab-not-front";
type TabFailure = { success: false; error: string; code: string };
const tabNotFront = (index: number): TabFailure => ({ success: false, error: `Tab ${index} is not in front, so this can't be checked.`, code: TAB_NOT_FRONT });
const tabGone = (index: number): TabFailure => ({ success: false, error: `Tab ${index} is gone or changed.`, code: "tab-gone" });

/** Null when `pin` is still open and in front; else why not. Read-only: it never switches tabs. */
async function tabProblem(run: CdpRunner, pin: TabPin): Promise<TabFailure | null> {
  const tabs = await listTabs(run, false);
  if (!tabs.success) return { success: false, error: tabs.error, code: tabs.code };
  if (tabPinMismatch(pin, tabs.value)) return tabGone(pin.index);
  return focusedTabIndex(tabs.value) === pin.index ? null : tabNotFront(pin.index);
}

/** Show `pin`'s tab, after checking it is still that page. Null when done. For explicit actions only. */
async function bringTabToFront(run: CdpRunner, pin: TabPin): Promise<TabFailure | null> {
  const tabs = await listTabs(run, false);
  if (!tabs.success) return { success: false, error: tabs.error, code: tabs.code };
  if (tabPinMismatch(pin, tabs.value)) return tabGone(pin.index);
  const switched = await selectTab(run, pin.index);
  if (switched.success) return null;
  return { success: false, error: switched.error, code: switched.code === "switch-failed" ? "no-page" : switched.code };
}

/** Failures of the browser itself: they say nothing about a page, so which tab is in front does not matter. */
const NO_ANSWER: ReadonlySet<string> = new Set(["unreachable", CDP_TIMEOUT, CDP_ABORTED]);

/**
 * Run `read` for `pin`'s tab only. use-cdp-cli has no way to address a page
 * without selecting it (eval, get and screenshot always run on its selected
 * tab), so the front tab is compared with the pin before AND after the read: a
 * different one means the answer is about another page, and it is dropped.
 * `bring` (explicit actions) shows the tab first instead of refusing; typing
 * never passes it. No pin (the captured tab is unknown) reads as is.
 */
export async function onTab<T extends { success: boolean; code?: string }>(
  run: CdpRunner,
  pin: TabPin | null,
  read: () => Promise<T>,
  opts: { bring?: boolean; drop?: (result: T) => void } = {},
): Promise<T | TabFailure> {
  if (!pin) return read();
  const before = await (opts.bring ? bringTabToFront(run, pin) : tabProblem(run, pin));
  if (before) return before;
  const result = await read();
  if (!result.success && NO_ANSWER.has(result.code ?? "")) return result;
  const after = await tabProblem(run, pin);
  if (!after) return result;
  opts.drop?.(result);
  return after;
}

/** The focused page's URL via `get url`, or null when unavailable (never fetched per row). */
export async function focusedTabUrl(run: CdpRunner): Promise<string | null> {
  const result = await cdpResult(run, ["get", "url", "html"]);
  if (!result.success) return null;
  const url = (result.value as { url?: unknown } | null)?.url;
  return typeof url === "string" ? url : null;
}
