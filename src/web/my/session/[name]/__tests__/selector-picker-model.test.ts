import { describe, expect, it } from "bun:test";
import type { PickNode } from "../../../../../lib/see-pick";
import { NODE_FLAG_STABLE_ID, NODE_FLAG_TESTID } from "../../../../../lib/see-pick";
import {
  buildList,
  inViewAtCapture,
  isInteresting,
  listAnnouncement,
  listCapNotice,
  listEmptyText,
  listPickCaption,
  listPickRequest,
  optionName,
  roleLabel,
  typeAhead,
  locationStrip,
  previewCrop,
  PREVIEW_BOX,
  PREVIEW_TEXT,
  type ListItem,
  CONTEXT_MAX_EDGE,
  contextAppend,
  contextLabel,
  contextPlan,
  type CaptureMeta as ContextCap,
} from "../selector-picker-model";
import {
  AIM_OFFSET,
  HOLD_MS,
  TAP_SLOP,
  ancestry,
  appendNote,
  appendText,
  chainAt,
  classify,
  commandLine,
  docRectToImage,
  errorView,
  hitTest,
  captureImageSize,
  imageToDoc,
  isStale,
  pickedAnnouncement,
  pickUnverified,
  rectOf,
  placeTag,
  rectMoved,
  selectorProblem,
  liveCountEligible,
  LIVE_COUNT_DEBOUNCE_MS,
  shellQuote,
  step,
  tagLabel,
  verdictOf,
  jpegCaption,
  ZOOM_MAX,
  clampZoom,
  imageToView,
  viewToDoc,
  viewToImage,
  wheelZoomFactor,
  zoomAt,
  nearestScroll,
  outsideViewport,
  pageCutOff,
  type CaptureMeta,
  type PreviewView,
} from "../selector-picker-model";
import { cases, nodes, sel } from "./selector-picker-fixture";

const cap = (mode: "page" | "full", dpr: number, sx: number, sy: number): CaptureMeta => ({
  mode,
  dpr,
  scroll: { x: sx, y: sy },
  viewport: { w: 1280, h: 800 },
  doc: { w: 1280, h: 2000 },
});

// ---- The 24 Spike 2 checks (model-check.mjs), ported ------------------------

describe("image px -> doc css (Spike 1 rule)", () => {
  it("page dpr1 unscrolled", () => expect(imageToDoc(100, 50, cap("page", 1, 0, 0))).toEqual({ x: 100, y: 50 }));
  it("page dpr2 scrolled y=1200", () => expect(imageToDoc(2080, 1360, cap("page", 2, 0, 1200))).toEqual({ x: 1040, y: 1880 }));
  it("page dpr3 scrolled x=10,y=30", () => expect(imageToDoc(300, 90, cap("page", 3, 10, 30))).toEqual({ x: 110, y: 60 }));
  it("full dpr2 ignores scroll", () => expect(imageToDoc(2080, 3760, cap("full", 2, 0, 1200))).toEqual({ x: 1040, y: 1880 }));
  it("full dpr1", () => expect(imageToDoc(1040, 1880, cap("full", 1, 0, 1200))).toEqual({ x: 1040, y: 1880 }));
});

describe("doc rect -> image px", () => {
  const send = { x: 1028, y: 1840, w: 228, h: 56 };
  it("box page dpr2 scrolled", () => expect(docRectToImage(send, cap("page", 2, 0, 1200))).toEqual({ x: 2056, y: 1280, w: 456, h: 112 }));
  it("box full dpr1", () => expect(docRectToImage(send, cap("full", 1, 0, 1200))).toEqual({ x: 1028, y: 1840, w: 228, h: 56 }));
  it("box page dpr3 top", () =>
    expect(docRectToImage({ x: 880, y: 12, w: 116, h: 40 }, cap("page", 3, 0, 0))).toEqual({ x: 2640, y: 36, w: 348, h: 120 }));
  for (const c of [cap("page", 1, 0, 0), cap("page", 2, 0, 1200), cap("page", 3, 10, 30), cap("full", 1, 0, 1200), cap("full", 2, 0, 1200)]) {
    it(`round trip ${c.mode} dpr${c.dpr} scroll ${c.scroll.y}`, () => {
      const img = docRectToImage(send, c);
      expect(imageToDoc(img.x, img.y, c)).toEqual({ x: send.x, y: send.y });
    });
  }
});

describe("fixture image size = captureImageSize(capture)", () => {
  // The spike's SVG sizes: page = viewport·dpr, full = doc·dpr.
  const expected: Record<string, { w: number; h: number }> = {
    "page-dpr2-scrolled": { w: 2560, h: 1600 },
    "full-dpr1": { w: 1280, h: 2000 },
    "page-dpr3-top": { w: 3840, h: 2400 },
    "page-dpr1-stale": { w: 1280, h: 800 },
  };
  for (const [id, c] of Object.entries(cases)) {
    it(`fixture ${id}`, () => expect(captureImageSize(c.capture)).toEqual(expected[id]!));
  }
});

describe("hit-test, true-ancestry chain, adjusted path, staleness", () => {
  it("hit send label (smallest)", () => expect(sel(hitTest(nodes, 1100, 1860))).toBe('[data-testid="send"] > span'));
  it("parent of label = send button", () => {
    const path = chainAt(nodes, 1100, 1860);
    expect(sel(step(path, hitTest(nodes, 1100, 1860)!.i, "parent"))).toBe('[data-testid="send"]');
  });
  it("chain is outermost-first, html before body", () => {
    expect(chainAt(nodes, 1100, 1860).map(sel)).toEqual(["html", "body", '[data-testid="composer"]', '[data-testid="send"]', '[data-testid="send"] > span']);
  });
  it("child clamps at innermost, parent clamps at html", () => {
    const path = chainAt(nodes, 1100, 1860);
    expect(step(path, path.at(-1)!.i, "child")!.i).toBe(path.at(-1)!.i);
    expect(step(path, path[0]!.i, "parent")!.i).toBe(path[0]!.i);
  });
  // Spike: the simulated verify. Shipped: the server returns adjusted=true and
  // the element on top; the client rebuilds the path through that element.
  it("naive hit under toast = hidden code; adjusted pick's path runs through #toast", () => {
    expect(sel(hitTest(nodes, 950, 1340))).toBe("#transcript > article:nth-of-type(9) code");
    const top = nodes.findIndex((_, i) => sel({ i }) === "#toast > span");
    expect(ancestry(nodes, top).map(sel)).toEqual(["html", "body", "#toast", "#toast > span"]);
  });
  it("walking up to a parent on purpose keeps the same path (no re-root, no V3a)", () => {
    const path = chainAt(nodes, 1100, 1860);
    const parent = step(path, path.at(-1)!.i, "parent")!;
    expect(step(path, parent.i, "child")!.i).toBe(path.at(-1)!.i);
  });
  it("V4 stale only when the scroll moved", () => {
    expect(isStale(cases["page-dpr2-scrolled"]!.capture, cases["page-dpr2-scrolled"]!.scrollAfter)).toBe(false);
    expect(isStale(cases["page-dpr1-stale"]!.capture, cases["page-dpr1-stale"]!.scrollAfter)).toBe(true);
  });
});

// ---- F2: area order and DOM ancestry diverge ---------------------------------

describe("F2 divergence: Parent walks DOM ancestry, not area order", () => {
  const toastSpan = nodes.findIndex((_, i) => sel({ i }) === "#toast > span");
  it("the toast counterexample: the span's parent is #toast, not the larger article <p> under it", () => {
    expect(sel(step(ancestry(nodes, toastSpan), toastSpan, "parent"))).toBe("#toast");
  });
  it("the inline code's true parent is its <p>, though #toast is larger and on top", () => {
    const path = chainAt(nodes, 950, 1340);
    expect(path.map(sel)).toEqual([
      "html",
      "body",
      "#transcript",
      "#transcript > article:nth-of-type(9)",
      "#transcript > article:nth-of-type(9) > p",
      "#transcript > article:nth-of-type(9) code",
    ]);
    expect(path.map(sel)).not.toContain("#toast");
  });
  it("skips zero-size ancestors and survives a dangling parent", () => {
    const n: PickNode[] = [
      [0, 0, 0, 100, 100, -1, "div", "", "", 0],
      [1, 0, 0, 0, 0, 0, "div", "", "", 0], // display:contents wrapper
      [2, 10, 10, 20, 20, 1, "div", "", "", 0],
      [3, 50, 50, 5, 5, 99, "div", "", "", 0], // parent not in the dump
    ];
    expect(ancestry(n, 2).map((r) => r.i)).toEqual([0, 2]);
    expect(ancestry(n, 3).map((r) => r.i)).toEqual([3]);
  });
  it("zero-size rects never win the hit-test", () => {
    expect(hitTest([[0, 0, 0, 100, 100, -1, "div", "", "", 0], [1, 10, 10, 0, 0, 0, "div", "", "", 0]], 10, 10)!.i).toBe(0);
  });
});

describe("V4 by DOM change", () => {
  it("rectMoved compares the pick's live rect with the dumped one (1px tolerance)", () => {
    expect(rectMoved({ x: 10, y: 10, w: 50, h: 20 }, { x: 10.5, y: 11, w: 50, h: 20 })).toBe(false);
    expect(rectMoved({ x: 10, y: 10, w: 50, h: 20 }, { x: 10, y: 40, w: 50, h: 20 })).toBe(true);
    expect(rectMoved(null, { x: 0, y: 0, w: 1, h: 1 })).toBe(false);
  });
});

describe("tag (F1 read-only label, F4 clamping)", () => {
  it("reads the tag column", () => {
    expect(rectOf([3, 1, 2, 30, 40, 0, "button", "button", "Send", 0])).toEqual({ i: 3, x: 1, y: 2, w: 30, h: 40, tag: "button" });
  });
  it("hit-test and ancestry keep the tag for the hover label", () => {
    const tagged: PickNode[] = [
      [0, 0, 0, 100, 100, -1, "html", "", "", 0],
      [1, 10, 10, 50, 20, 0, "button", "", "", 0],
    ];
    expect(tagLabel(hitTest(tagged, 20, 20)!.tag, hitTest(tagged, 20, 20)!)).toBe("button · 50×20");
    expect(ancestry(tagged, 1).map((r) => r.tag)).toEqual(["html", "button"]);
  });
  it("labels tag · W×H, or the size alone without a tag name", () => {
    expect(tagLabel("button", { w: 320.4, h: 43.6 })).toBe("button · 320×44");
  });
  it("sits above the box when there is room", () =>
    expect(placeTag({ left: 100, top: 100, width: 50, height: 20 }, { width: 80, height: 18 }, { width: 500, height: 300 })).toEqual({ left: 100, top: 78 }));
  it("flips below the box at the top edge", () =>
    expect(placeTag({ left: 100, top: 5, width: 50, height: 20 }, { width: 80, height: 18 }, { width: 500, height: 300 })).toEqual({ left: 100, top: 29 }));
  it("clamps to the right and left edges", () => {
    expect(placeTag({ left: 480, top: 100, width: 20, height: 20 }, { width: 80, height: 18 }, { width: 500, height: 300 }).left).toBe(420);
    expect(placeTag({ left: -30, top: 100, width: 60, height: 20 }, { width: 80, height: 18 }, { width: 500, height: 300 }).left).toBe(0);
  });
  it("clamps to the bottom when the box fills the area", () =>
    expect(placeTag({ left: 0, top: 0, width: 500, height: 300 }, { width: 80, height: 18 }, { width: 500, height: 300 }).top).toBe(282));
});

describe("touch constants (OQ-10, tunable)", () => {
  it("hold 300ms, slop 10px, aim 40px above the finger", () => expect([HOLD_MS, TAP_SLOP, AIM_OFFSET]).toEqual([300, 10, 40]));
});

// ---- Append rules (spec §1a, flow §4): exact strings -------------------------

describe("append strings", () => {
  const line = (selector: string, o: { matchCount?: number; unreachable?: boolean; addAnyway?: boolean } = {}) =>
    commandLine(selector, appendNote({ selector, ...o }));
  it("CSS, 1 match", () => expect(line('[data-testid="send"]', { matchCount: 1 })).toBe(`\`!use-code-cli see '[data-testid="send"]'\``));
  it("CSS, N>1 (P6) with pick-time N", () => expect(line("nav a", { matchCount: 3 })).toBe("`!use-code-cli see 'nav a'  # matches 3 elements; first is used`"));
  it("CSS, 0 + Add anyway (P1+P7)", () => expect(line("#send-btn", { matchCount: 0, addAnyway: true })).toBe("`!use-code-cli see '#send-btn'  # no match when added`"));
  it("@ref", () => expect(line("@e12")).toBe("`!use-code-cli see '@e12'  # content only: no size check`"));
  it("@ref keeps its own comment even when unreachable", () => expect(line("@e12", { unreachable: true })).toBe("`!use-code-cli see '@e12'  # content only: no size check`"));
  it("typed CSS, browser unreachable (P2+P7)", () =>
    expect(line('[data-testid="send"]', { unreachable: true })).toBe(`\`!use-code-cli see '[data-testid="send"]'  # not checked: browser unreachable\``));
  it("quotes single quotes POSIX-style, like see", () => {
    expect(shellQuote("a[title='x']")).toBe(`'a[title='\\''x'\\'']'`);
    expect(commandLine("  #a  ")).toBe("`!use-code-cli see '#a'`");
  });
  it("appends at the end, prefixing \\n only when needed", () => {
    expect(appendText("", "L")).toBe("L");
    expect(appendText("hi", "L")).toBe("hi\nL");
    expect(appendText("hi\n", "L")).toBe("hi\nL");
  });
});

describe("selector classification", () => {
  it("@eN is a ref; anything else is CSS", () => {
    expect(classify("@e12")).toBe("ref");
    expect(classify(" @e3 ")).toBe("ref");
    expect(classify("@e")).toBe("css");
    expect(classify("#send")).toBe("css");
  });
  it("blocks empty and a leading -", () => {
    expect(selectorProblem("  ")).toBe("Enter a CSS selector or @ref.");
    expect(selectorProblem("--x")).toBe(`Invalid selector "--x": it must not start with "-".`);
    expect(selectorProblem("[title='a`b']")).toBe("Selector contains a backtick, which breaks the added command. Rename or adjust the attribute.");
    expect(selectorProblem("`")).toBe("Selector contains a backtick, which breaks the added command. Rename or adjust the attribute.");
    expect(selectorProblem('[data-testid="a\nb"]')).toBe("Selector contains a line break or control character, which breaks the added command.");
    expect(selectorProblem("#a\tb")).toBe("Selector contains a line break or control character, which breaks the added command.");
    expect(selectorProblem("#ok")).toBeNull();
  });
  it("§3a.1 D2: the live count is only for typed, valid CSS while the browser is reachable", () => {
    const ok = { selector: "#ok", fromPick: false, browserDown: false, captureReady: true };
    expect(liveCountEligible(ok)).toBe(true);
    expect(liveCountEligible({ ...ok, selector: "  " })).toBe(false);
    expect(liveCountEligible({ ...ok, selector: "@e12" })).toBe(false);
    expect(liveCountEligible({ ...ok, selector: "--x" })).toBe(false);
    expect(liveCountEligible({ ...ok, fromPick: true })).toBe(false);
    expect(liveCountEligible({ ...ok, browserDown: true })).toBe(false);
    expect(liveCountEligible({ ...ok, captureReady: false })).toBe(false);
    expect(LIVE_COUNT_DEBOUNCE_MS).toBe(400);
  });
  it("announces picks per flow §5", () => {
    expect(pickedAnnouncement('[data-testid="send"]', 1)).toBe('Picked [data-testid="send"], measurable, 1 match.');
    expect(pickedAnnouncement("nav a", 3)).toBe("Picked nav a, measurable, 3 matches.");
    expect(pickedAnnouncement("@e4", 1)).toBe("Picked @e4, content only.");
    expect(pickedAnnouncement('[data-testid="send"]', 1, true)).toBe('Picked [data-testid="send"], measurable, 1 match, not verified.');
    expect(pickedAnnouncement("nav a", 3, true)).toBe("Picked nav a, measurable, 3 matches, not verified.");
  });
});

describe("capture verdict (see reconcile mirror) and error states", () => {
  const base = { path: "/u/see-1.png", url: "/my/api/upload-list/see-1.png", marker: "[image: /u/see-1.png]" };
  it("MATCH when round(round(rect)·dpr) equals the pixels", () => {
    expect(verdictOf({ ...base, mode: "element", rect: { x: 0, y: 0, width: 320.4, height: 44 }, dpr: 2, pixels: { width: 640, height: 88 } }).kind).toBe("match");
  });
  it("MISMATCH otherwise", () => {
    const v = verdictOf({ ...base, mode: "element", rect: { x: 0, y: 0, width: 320, height: 44 }, dpr: 2, pixels: { width: 640, height: 96 } });
    expect(v).toMatchObject({ kind: "mismatch", expected: { w: 640, h: 88 }, got: { w: 640, h: 96 } });
  });
  it("@ref element capture = content only; page/full = no size invariant", () => {
    expect(verdictOf({ ...base, mode: "element", selector: "@e1" }).kind).toBe("content");
    expect(verdictOf({ ...base, mode: "page" }).kind).toBe("page");
    expect(verdictOf({ ...base, mode: "full" }).kind).toBe("page");
  });
  it("OQ-17: JPEG caption only when see retried as JPEG", () => {
    expect(jpegCaption({ jpegQuality: 80 })).toBe("Saved as JPEG (quality 80) to fit the size limit; fine text may look softer.");
    expect(jpegCaption({ jpegQuality: 50 })).toBe("Saved as JPEG (quality 50) to fit the size limit; fine text may look softer.");
    expect(jpegCaption({})).toBeNull();
    expect(jpegCaption(base)).toBeNull();
  });
  it("maps API codes to S6/S8a/S8b/S8e/S8d/S8c with the verbatim detail", () => {
    expect(errorView("not-found", 'No element matches selector "#x".').state).toBe("S6");
    expect(errorView("unreachable", "Screenshot failed: boom").state).toBe("S8a");
    expect(errorView("not-rendered", "hidden").title).toStartWith("This element is hidden");
    expect(errorView("not-rendered", "hidden").title).not.toContain("connect --auto");
    expect(errorView("zero-size", "zero").state).toBe("S8e");
    expect(errorView("too-large", "Image is 14.2 MB; the limit is 10 MB.")).toMatchObject({ state: "S8d", detail: "Image is 14.2 MB; the limit is 10 MB." });
    expect(errorView("no-image", "Screenshot produced no image", "@e3").hint).toBe("If this is an @ref, try a CSS selector for a clearer error.");
    expect(errorView("no-image", "Screenshot produced no image", "#a").hint).toBeUndefined();
    expect(errorView("file-error", "x").state).toBe("S8c");
  });
  it("too-large from Scan full page is S8d-full with the v3.4.1 copy; elsewhere it stays S8d", () => {
    const msg = "Image is 14.2 MB; the limit is 10 MB.";
    expect(errorView("too-large", msg, undefined, "full")).toEqual({
      state: "S8d-full",
      title: "This page is too long to scan at once.",
      body: "The full-page image would be over the 10 MB limit. Text pages usually fit up to about 15,000 px tall; pages with many images reach the limit much sooner.",
      hint: "Scroll the page in your browser to the part you need, then choose Scan visible part. Or type a selector.",
      detail: msg,
    });
    expect(errorView("too-large", msg, undefined, "page").state).toBe("S8d");
    expect(errorView("too-large", msg).state).toBe("S8d");
    expect(errorView("unreachable", "x", undefined, "full").state).toBe("S8a");
  });
});

// ---- Preview zoom + container scroll (OQ-11 interim) --------------------------

describe("preview view maths: display -> /zoom -> /fit -> doc", () => {
  const send = { x: 1028, y: 1840, w: 228, h: 56 };
  // Round trips over dpr 1/2/3 × zoom 1/2/4 × container scroll, page and full.
  for (const mode of ["page", "full"] as const) {
    for (const dpr of [1, 2, 3]) {
      for (const zoom of [1, 2, 4]) {
        for (const [sx, sy] of [[0, 0], [37, 410]] as const) {
          it(`${mode} dpr${dpr} zoom${zoom} scroll ${sx},${sy}: doc -> view -> doc`, () => {
            const c = cap(mode, dpr, 0, mode === "page" ? 1200 : 0);
            const img = docRectToImage(send, c);
            const v: PreviewView = { fit: 988 / (1280 * dpr), zoom, scrollX: sx, scrollY: sy };
            const at = imageToView(img.x + 1, img.y + 1, v);
            const d = viewToDoc(at.vx, at.vy, v, c, { w: 1e6, h: 1e6 })!;
            expect(d.x).toBeCloseTo(send.x + 1 / dpr, 9);
            expect(d.y).toBeCloseTo(send.y + 1 / dpr, 9);
          });
        }
      }
    }
  }
  it("a concrete zoomed + scrolled point: page dpr2 scrolled y=1200, fit 0.5, zoom 2, scroll 300,200", () => {
    // display px (500, 160) + scroll (300, 200) = (800, 360) / (0.5·2) = image (800, 360) -> doc (400, 1380)
    const v: PreviewView = { fit: 0.5, zoom: 2, scrollX: 300, scrollY: 200 };
    expect(viewToImage(500, 160, v)).toEqual({ px: 800, py: 360 });
    expect(viewToDoc(500, 160, v, cap("page", 2, 0, 1200), { w: 2560, h: 1600 })).toEqual({ x: 400, y: 1380 });
  });
  it("off-image points are null", () => {
    const v: PreviewView = { fit: 0.5, zoom: 1, scrollX: 0, scrollY: 0 };
    expect(viewToDoc(-1, 10, v, cap("page", 2, 0, 0), { w: 2560, h: 1600 })).toBeNull();
    expect(viewToDoc(1280, 10, v, cap("page", 2, 0, 0), { w: 2560, h: 1600 })).toBeNull();
  });
  it("zoomAt keeps the image point under the cursor fixed", () => {
    const v: PreviewView = { fit: 0.4, zoom: 1.5, scrollX: 120, scrollY: 60 };
    for (const next of [2, 4, 1.6]) { // zooming out far enough to hit scroll 0 is clamped by design
      const before = viewToImage(333, 211, v);
      const after = viewToImage(333, 211, zoomAt(v, next, 333, 211));
      expect(after.px).toBeCloseTo(before.px, 9);
      expect(after.py).toBeCloseTo(before.py, 9);
    }
  });
  it("zoomAt clamps zoom to [1, 8] and scroll at 0", () => {
    const v: PreviewView = { fit: 0.4, zoom: 2, scrollX: 10, scrollY: 0 };
    expect(zoomAt(v, 50, 0, 0).zoom).toBe(ZOOM_MAX);
    expect(zoomAt(v, 0.2, 400, 300)).toEqual({ fit: 0.4, zoom: 1, scrollX: 0, scrollY: 0 });
    expect(clampZoom(NaN)).toBe(1);
  });
  it("ctrl+wheel: scrolling up zooms in, down zooms out", () => {
    expect(wheelZoomFactor(-100)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100)).toBeLessThan(1);
    expect(wheelZoomFactor(0)).toBe(1);
  });
});

describe("long pages: nearest scroll, viewport bounds, cut-off page captures", () => {
  it("nearestScroll moves the least to reveal a box, and not at all when visible", () => {
    expect(nearestScroll(100, 50, 0, 400)).toBe(0);
    expect(nearestScroll(500, 50, 0, 400)).toBe(150);
    expect(nearestScroll(20, 50, 300, 400)).toBe(20);
    expect(nearestScroll(100, 900, 0, 400)).toBe(100); // taller than the viewport: its top edge
    expect(nearestScroll(100, 50, 0, 0)).toBe(0);
  });
  it("outsideViewport uses the capture's scroll + viewport", () => {
    const c = cap("full", 1, 0, 1200);
    expect(outsideViewport(c, { x: 10, y: 1500 })).toBe(false);
    expect(outsideViewport(c, { x: 10, y: 100 })).toBe(true);
    expect(outsideViewport(c, { x: 10, y: 2000 })).toBe(true);
    expect(outsideViewport(c, { x: 1280, y: 1500 })).toBe(true);
  });
  it("pageCutOff: only page captures of a document larger than the viewport", () => {
    expect(pageCutOff(cap("page", 2, 0, 0))).toBe(true); // doc 2000 > viewport 800
    expect(pageCutOff(cap("full", 2, 0, 0))).toBe(false);
    expect(pageCutOff({ ...cap("page", 1, 0, 0), doc: { w: 1280, h: 800 } })).toBe(false);
  });
});

describe("unverified picks (caption + announcement share one rule)", () => {
  const c = cap("full", 1, 0, 0);
  it("only an unverified, unadjusted click outside the capture viewport counts", () => {
    expect(pickUnverified({ verified: false, adjusted: false }, { x: 10, y: 1860 }, c)).toBe(true);
    expect(pickUnverified({ verified: false, adjusted: false }, { x: 10, y: 100 }, c)).toBe(false); // inside: other reason
    expect(pickUnverified({ verified: true, adjusted: false }, { x: 10, y: 1860 }, c)).toBe(false);
    expect(pickUnverified({ verified: false, adjusted: true }, { x: 10, y: 1860 }, c)).toBe(false);
    expect(pickUnverified({ verified: false, adjusted: false }, null, c)).toBe(false); // Parent/Child step
    expect(pickUnverified({ verified: false, adjusted: false }, { x: 10, y: 1860 }, null)).toBe(false);
  });
});

// ---- Element list (§3c, OQ-13) ----------------------------------------------

describe("Element list (§3c)", () => {
  // Page capture: viewport 1280×800 scrolled to y=1000 (in view = y 1000..1800).
  const cap = { mode: "page" as const, dpr: 2, scroll: { x: 0, y: 1000 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 4000 } };
  const full = { ...cap, mode: "full" as const };
  const L: PickNode[] = [
    [0, 0, 0, 1280, 4000, -1, "body", "body", "", 0],
    [1, 0, 1000, 1280, 56, 0, "header", "banner", "", 0],
    [2, 20, 1010, 80, 20, 1, "a", "link", "Sessions", NODE_FLAG_TESTID],
    [3, 0, 1060, 1280, 640, 0, "main", "main", "", 0],
    [4, 20, 1070, 640, 32, 3, "h2", "heading", "Chat", 0],
    [5, 20, 1110, 300, 44, 3, "div", "div", "plain text", 0],
    [6, 20, 1160, 300, 44, 3, "div", "div", "has id", NODE_FLAG_STABLE_ID],
    [7, 340, 1160, 320, 44, 3, "button", "button", "Send", NODE_FLAG_TESTID],
    [8, 0, 3800, 1280, 120, 0, "footer", "contentinfo", "", 0],
    [9, 20, 3820, 64, 20, 8, "a", "link", "Privacy", 0],
  ];
  const opt = (items: ListItem[]) => items.filter((it) => it.kind === "option") as Extract<ListItem, { kind: "option" }>[];

  it("flag bits are the API's", () => {
    expect([NODE_FLAG_TESTID, NODE_FLAG_STABLE_ID]).toEqual([1, 2]);
  });
  it("interesting = interactive role, data-testid, stable #id, heading or landmark", () => {
    expect(L.filter(isInteresting).map((n) => n[0])).toEqual([1, 2, 3, 4, 6, 7, 8, 9]);
  });
  it("heading level comes from the tag; other roles pass through", () => {
    expect(roleLabel(L[4]!)).toBe("heading 2");
    expect(roleLabel(L[7]!)).toBe("button");
  });
  it("in view = the rect intersects the viewport rect at capture time", () => {
    expect(inViewAtCapture(L[7]!, cap)).toBe(true);
    expect(inViewAtCapture(L[9]!, cap)).toBe(false);
    expect(inViewAtCapture([0, 0, 900, 10, 101, -1, "div", "", "", 0], cap)).toBe(true); // straddles the top edge
    expect(inViewAtCapture([0, 0, 900, 10, 100, -1, "div", "", "", 0], cap)).toBe(false); // ends exactly at it
  });
  it("page capture: in-view interesting rows only, DOM order, group rows + one indent step", () => {
    const m = buildList(L, cap, false);
    expect(m.items.every((it) => it.kind === "option")).toBe(true);
    expect(m.options.map((o) => [o.i, o.group, o.indent])).toEqual([
      [1, true, false],
      [2, false, true],
      [3, true, false],
      [4, true, false],
      [6, false, true],
      [7, false, true],
    ]);
    expect([m.total, m.capped]).toEqual([6, false]);
    expect(buildList(L, cap, true).options.map((o) => o.i)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
  it("full capture: two sections, In view when captured then Rest of the page", () => {
    const m = buildList(L, full, false);
    expect(m.items.map((it) => (it.kind === "section" ? it.label : it.i))).toEqual(["In view when captured", 1, 2, 3, 4, 6, 7, "Rest of the page", 8, 9]);
    expect(opt(m.items).find((o) => o.i === 9)!.indent).toBe(true);
    expect(m.total).toBe(8);
  });
  it("the cap counts after the filter and fills In view first", () => {
    const m = buildList(L, full, false, 7);
    expect(m.options.map((o) => o.i)).toEqual([1, 2, 3, 4, 6, 7, 8]);
    expect([m.total, m.capped]).toEqual([8, true]);
    const tight = buildList(L, full, false, 3);
    expect(tight.items.map((it) => (it.kind === "section" ? it.section : it.i))).toEqual(["view", 1, 2, 3]);
  });
  it("cap notices, empty states and the live-region text (final copy)", () => {
    const capped = { total: 6012, options: new Array(2000), capped: true };
    expect(listCapNotice(capped, false)).toBe("Showing the first 2,000 of 6,012 matching elements. Type a selector, or pick on the page, to reach the rest.");
    expect(listCapNotice({ ...capped, total: 24031 }, true)).toBe("Showing the first 2,000 of 24,031 elements. Turn off Show all, type a selector, or pick on the page, to reach the rest.");
    expect(listAnnouncement(capped, false)).toBe(listCapNotice(capped, false));
    expect(listAnnouncement({ total: 48, options: new Array(48), capped: false }, false)).toBe("48 elements listed.");
    expect(listAnnouncement({ total: 1, options: new Array(1), capped: false }, false)).toBe("1 element listed.");
    expect(listEmptyText("page")).toBe("No buttons, links, fields, headings or landmarks in the visible part of the page.");
    expect(listEmptyText("full")).toBe("No buttons, links, fields, headings or landmarks on this page.");
  });
  it("option names: <role>, <name> [, in view | , below the visible part] [, group]", () => {
    const page = buildList(L, cap, false).options;
    expect(optionName(page.find((o) => o.i === 7)!)).toBe("button, Send");
    expect(optionName(page.find((o) => o.i === 1)!)).toBe("banner, (no name), group");
    const f = buildList(L, full, false).options;
    expect(optionName(f.find((o) => o.i === 7)!)).toBe("button, Send, in view");
    expect(optionName(f.find((o) => o.i === 4)!)).toBe("heading 2, Chat, in view, group");
    expect(optionName(f.find((o) => o.i === 9)!)).toBe("link, Privacy, below the visible part");
  });
  it("type-ahead: prefix match from the active row, wraps, repeated key cycles, skips (no name)", () => {
    const names = [{ name: "Send" }, { name: "(no name)" }, { name: "Sessions" }, { name: "Chat" }, { name: "Settings" }];
    expect(typeAhead(names, 0, "s")).toBe(2);
    expect(typeAhead(names, 2, "s")).toBe(4);
    expect(typeAhead(names, 4, "s")).toBe(0);
    expect(typeAhead(names, 0, "set")).toBe(4);
    expect(typeAhead(names, 0, "ss")).toBe(2);
    expect(typeAhead(names, 3, "(")).toBe(3);
    expect(typeAhead(names, 1, "zzz")).toBe(1);
  });
  it("list picks are verify-only: in-view rows send the visible-part centre, off-view rows no point", () => {
    expect(listPickRequest(L[7]!, cap)).toEqual({ i: 7, keep: true, x: 500, y: 1182 });
    // Clipped to the viewport: body spans 0..4000, its visible part is 1000..1800.
    expect(listPickRequest(L[0]!, cap)).toEqual({ i: 0, keep: true, x: 640, y: 1400 });
    expect(listPickRequest(L[9]!, cap)).toEqual({ i: 9, keep: true });
  });
  it("card captions: covered when a point was sent, outside when none was, none when verified", () => {
    expect(listPickCaption(false, true)).toBe("Not verified (another element is on top)");
    expect(listPickCaption(false, false)).toBe("Not verified (outside the visible area)");
    expect(listPickCaption(true, true)).toBeNull();
  });
});

describe("Element list preview crop (§3d)", () => {
  const cap = { mode: "page" as const, dpr: 2, scroll: { x: 0, y: 1000 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 4000 } };
  const img = { w: 2560, h: 1600 };
  const pane = PREVIEW_BOX.dialog;
  const crop = (r: { x: number; y: number; w: number; h: number }, c: any = cap, i = img, p: { w: number; h: number } = pane) => previewCrop(r, c, i, p) as any;

  it("pane boxes and fallback copy are the spec's", () => {
    expect(PREVIEW_BOX).toEqual({ dialog: { w: 256, h: 160 }, sheet: { w: 256, h: 112 } });
    expect(PREVIEW_TEXT).toEqual({
      none: "Move through the list to see each element here.",
      nosize: "This element has no size, so there is nothing to show.",
      outside: "Below the visible part of the page. Scan full page to see it.",
    });
  });
  it("element + 24px context, fitted to 256×160, centred, page maths (rect − scroll)·dpr", () => {
    const c = crop({ x: 340, y: 1160, w: 320, h: 44 });
    // context 368×100 CSS px -> 256/368 pane px per CSS px -> /dpr per image px
    expect(c.kind).toBe("crop");
    expect(c.scale).toBeCloseTo(256 / 368 / 2, 6);
    expect(c.box.width).toBeCloseTo((320 * 256) / 368, 6);
    expect(c.box.left + c.box.width / 2).toBeCloseTo(128, 6);
    expect(c.box.top + c.box.height / 2).toBeCloseTo(80, 6);
    // the image's own origin: element image x = 680 -> 680·scale + tx = box.left
    expect(680 * c.scale + c.tx).toBeCloseTo(c.box.left, 6);
    expect(c.clipped).toEqual({ top: false, right: false, bottom: false, left: false });
  });
  it("small elements get the 160×100 minimum box; nothing is upscaled past 2×", () => {
    expect(crop({ x: 100, y: 1100, w: 10, h: 10 }).scale * 2).toBeCloseTo(1.6, 6);
    expect(crop({ x: 100, y: 1100, w: 10, h: 10 }, cap, img, { w: 1000, h: 1000 }).scale * 2).toBe(2);
  });
  it("full captures use rect·dpr", () => {
    const full = { ...cap, mode: "full" as const };
    const c = crop({ x: 20, y: 3820, w: 64, h: 20 }, full, { w: 2560, h: 8000 });
    expect((20 * 2 + 64) * c.scale + c.tx).toBeCloseTo(128, 6);
    expect((3820 * 2 + 20) * c.scale + c.ty).toBeCloseTo(80, 6);
  });
  it("no size, entirely outside the image, and clipped (dashed sides) cases", () => {
    expect(crop({ x: 10, y: 1100, w: 0, h: 30 })).toEqual({ kind: "nosize" });
    expect(crop({ x: 10, y: 2500, w: 80, h: 30 })).toEqual({ kind: "outside" });
    const body = crop({ x: 0, y: 0, w: 1280, h: 4000 });
    expect(body.clipped).toEqual({ top: true, right: false, bottom: true, left: false });
    // only the visible part (the whole 1280×800 viewport) is fitted and outlined
    expect(body.box.width / body.box.height).toBeCloseTo(1280 / 800, 6);
  });
  it("location strip: element tick and the original viewport box as % of the document", () => {
    expect(locationStrip({ y: 3800, h: 120 }, cap)).toEqual({ tick: 96.5, viewport: { top: 25, height: 20 } });
    expect(locationStrip({ y: 5000, h: 10 }, cap).tick).toBe(100);
  });
});

// ---- Context image (§1b, OQ-20) ---------------------------------------------

describe("context image plan (§1b)", () => {
  const vp = { w: 1280, h: 800 };
  const pageCap: ContextCap = { mode: "page", dpr: 2, scroll: { x: 0, y: 1200 }, viewport: vp, doc: { w: 1280, h: 2000 } };
  const fullCap: ContextCap = { mode: "full", dpr: 2, scroll: { x: 0, y: 400 }, viewport: vp, doc: { w: 1280, h: 6000 } };
  const pageImg = { w: 2560, h: 1600 };
  const fullImg = { w: 2560, h: 12000 };
  const send = { rect: { x: 1060, y: 1852, w: 164, h: 32 }, selector: '[data-testid="send"]' };

  it("page capture: the whole capture at 1× CSS px, the picked rect boxed relative to the scroll", () => {
    const plan = contextPlan(pageCap, pageImg, send);
    expect(plan.src).toEqual({ x: 0, y: 0, w: 2560, h: 1600 });
    expect(plan.out).toEqual({ w: 1280, h: 800 });
    expect(plan.box).toEqual({ left: 1060, top: 652, width: 164, height: 32 });
    expect(plan.label).toBe('[data-testid="send"]');
  });

  it("full capture: a viewport window centred vertically on the element", () => {
    const plan = contextPlan(fullCap, fullImg, { rect: { x: 100, y: 3000, w: 200, h: 100 }, selector: "#a" });
    // centre 3050 - 400 = 2650 → image px ×2.
    expect(plan.src).toEqual({ x: 0, y: 5300, w: 2560, h: 1600 });
    expect(plan.out).toEqual({ w: 1280, h: 800 });
    expect(plan.box).toEqual({ left: 100, top: 350, width: 200, height: 100 });
  });

  it("full capture: the window clamps to the document's top and bottom", () => {
    expect(contextPlan(fullCap, fullImg, { rect: { x: 0, y: 10, w: 50, h: 20 }, selector: "#t" }).src.y).toBe(0);
    expect(contextPlan(fullCap, fullImg, { rect: { x: 0, y: 5990, w: 50, h: 10 }, selector: "#b" }).src.y).toBe((6000 - 800) * 2);
  });

  it("full capture: a tall element grows the window to fit it", () => {
    const plan = contextPlan(fullCap, fullImg, { rect: { x: 0, y: 1000, w: 1280, h: 1200 }, selector: "#tall" });
    expect(plan.src).toEqual({ x: 0, y: 2000, w: 2560, h: 2400 });
    // long edge 1280×1200 is within the cap: still 1× CSS px.
    expect(plan.out).toEqual({ w: 1280, h: 1200 });
    expect(plan.box).toEqual({ left: 0, top: 0, width: 1280, height: 1200 });
  });

  it("full capture: an element taller than the cap gets a capped, top-aligned window", () => {
    const plan = contextPlan(fullCap, fullImg, { rect: { x: 0, y: 1000, w: 1280, h: 3000 }, selector: "#huge" });
    expect(plan.src.y).toBe(2000);
    expect(plan.src.h).toBe(CONTEXT_MAX_EDGE * 2);
    expect(Math.max(plan.out.w, plan.out.h)).toBe(CONTEXT_MAX_EDGE);
    expect(plan.box!.top).toBe(0);
  });

  it("typed selector: the viewport at capture time, unannotated", () => {
    expect(contextPlan(pageCap, pageImg, null)).toEqual({ src: { x: 0, y: 0, w: 2560, h: 1600 }, out: { w: 1280, h: 800 }, box: null, label: null });
    const full = contextPlan(fullCap, fullImg, null);
    expect(full.src).toEqual({ x: 0, y: 800, w: 2560, h: 1600 });
    expect(full.box).toBeNull();
  });

  it("a picked rect outside the window draws no box and no label", () => {
    const plan = contextPlan(pageCap, pageImg, { rect: { x: 0, y: 100, w: 50, h: 20 }, selector: "#above" });
    expect(plan.box).toBeNull();
    expect(plan.label).toBeNull();
  });

  it("label: at most 40 chars, the 40th an ellipsis when cut", () => {
    expect(contextLabel("#short")).toBe("#short");
    const long = "main > section:nth-of-type(3) > div.card > button.primary";
    expect(contextLabel(long)).toHaveLength(40);
    expect(contextLabel(long)).toBe(`${long.slice(0, 39)}…`);
    expect(contextLabel("x".repeat(40))).toBe("x".repeat(40));
  });

  it("append payload: the marker line, then the unchanged selector line", () => {
    const line = "`!use-code-cli see '#a'`";
    expect(contextAppend("/u/ctx.jpg", line)).toBe("[image: /u/ctx.jpg]\n`!use-code-cli see '#a'`");
    expect(contextAppend(null, line)).toBe(line);
  });
});
