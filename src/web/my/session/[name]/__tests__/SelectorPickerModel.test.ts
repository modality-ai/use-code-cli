import { describe, expect, it, spyOn } from "bun:test";
// REASON: The namespace form makes the resolverAvailable() flip stubbable, because a local import binding cannot be spied on.
import * as model from "../SelectorPickerModel";
import type { PickNode } from "../../../../../lib/see-pick";
import { NODE_FLAG_STABLE_ID, NODE_FLAG_TESTID } from "../../../../../lib/see-pick";
import {
  buildList,
  matchesQuery,
  queryTerms,
  inViewAtCapture,
  isInteresting,
  listAnnouncement,
  listCapNotice,
  listEmptyText,
  listPickCaption,
  listPickRequest,
  SHADOW_HOST_CAPTION,
  shadowHostCaption,
  optionName,
  typeAhead,
  locationStrip,
  previewCrop,
  PREVIEW_BOX,
  type ListItem,
  CONTEXT_MAX_EDGE,
  contextLabel,
  contextPlan,
  placeInScan,
  advisoryBoxes,
  capMoreText,
  type CaptureMeta as ContextCap,
} from "../SelectorPickerModel";
import {
  ancestry,
  appendNote,
  appendText,
  runLine,
  chainAt,
  classify,
  contentOnlyNotice,
  kindBadgeLabel,
  resolverAvailable,
  pickMessage,
  pageLine,
  sourceLine,
  PICK_HEADER,
  markerLine,
  formatPageRequest,
  pageContextSegment,
  sanitizeContextText,
  sanitizePageUrl,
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
  step,
  tagLabel,
  verdictOf,
  zoomStep,
  ZOOM_FIT,
  ZOOM_MAX,
  ZOOM_MIN,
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
} from "../SelectorPickerModel";
import { eachCase } from "../../../../../lib/__tests__/named-cases";
import { cases, nodes, sel } from "./selector-picker-fixture";

const cap = (mode: "page" | "full", dpr: number, sx: number, sy: number): CaptureMeta => ({
  mode,
  dpr,
  scroll: { x: sx, y: sy },
  viewport: { w: 1280, h: 800 },
  doc: { w: 1280, h: 2000 },
});

describe("image px <-> doc css (Spike 1 rule)", () => {
  type Point = { x: number; y: number };
  type Box = Point & { w: number; h: number };
  const send = { x: 1028, y: 1840, w: 228, h: 56 };
  it("image px -> doc css: page adds the scroll, full does not", () => {
    eachCase<[number, number, CaptureMeta, Point]>({
      "page dpr1 unscrolled": [100, 50, cap("page", 1, 0, 0), { x: 100, y: 50 }],
      "page dpr2 scrolled y=1200": [2080, 1360, cap("page", 2, 0, 1200), { x: 1040, y: 1880 }],
      "page dpr3 scrolled x=10,y=30": [300, 90, cap("page", 3, 10, 30), { x: 110, y: 60 }],
      "full dpr2 ignores scroll": [2080, 3760, cap("full", 2, 0, 1200), { x: 1040, y: 1880 }],
      "full dpr1": [1040, 1880, cap("full", 1, 0, 1200), { x: 1040, y: 1880 }],
    }, ([px, py, c, doc]) => expect(imageToDoc(px, py, c)).toEqual(doc));
  });
  it("doc rect -> image px, and back to the same doc point", () => {
    eachCase<[Box, CaptureMeta, Box]>({
      "page dpr2 scrolled": [send, cap("page", 2, 0, 1200), { x: 2056, y: 1280, w: 456, h: 112 }],
      "page dpr3 scrolled both ways": [send, cap("page", 3, 10, 30), { x: 3054, y: 5430, w: 684, h: 168 }],
      "full dpr1": [send, cap("full", 1, 0, 1200), { x: 1028, y: 1840, w: 228, h: 56 }],
      "page dpr3 top": [{ x: 880, y: 12, w: 116, h: 40 }, cap("page", 3, 0, 0), { x: 2640, y: 36, w: 348, h: 120 }],
    }, ([rect, c, image]) => {
      expect(docRectToImage(rect, c)).toEqual(image);
      expect(imageToDoc(image.x, image.y, c)).toEqual({ x: rect.x, y: rect.y });
    });
  });
  it("captureImageSize: page = viewport·dpr, full = doc·dpr", () => {
    eachCase<[string, { w: number; h: number }]>({
      "page dpr2": ["page-dpr2-scrolled", { w: 2560, h: 1600 }],
      "full dpr1": ["full-dpr1", { w: 1280, h: 2000 }],
      "page dpr3": ["page-dpr3-top", { w: 3840, h: 2400 }],
    }, ([id, size]) => expect(captureImageSize(cases[id]!.capture)).toEqual(size));
  });
});

describe("hit-test and Parent/Child (true DOM ancestry, not area order: F2)", () => {
  it("the smallest rect wins; the chain is outermost-first; steps clamp at both ends", () => {
    const hit = hitTest(nodes, 1100, 1860)!;
    expect(sel(hit)).toBe('[data-testid="send"] > span');
    const path = chainAt(nodes, 1100, 1860);
    expect(path.map(sel)).toEqual(["html", "body", '[data-testid="composer"]', '[data-testid="send"]', '[data-testid="send"] > span']);
    const parent = step(path, hit.i, "parent")!;
    expect(sel(parent)).toBe('[data-testid="send"]');
    expect(step(path, parent.i, "child")!.i).toBe(hit.i);
    expect(step(path, hit.i, "child")!.i).toBe(hit.i);
    expect(step(path, path[0]!.i, "parent")!.i).toBe(path[0]!.i);
  });
  it("code under the toast: the code's parents are its article, the toast text's are #toast", () => {
    // INFO: The naive hit is the code hidden under the toast; #toast is larger and on top, yet no ancestor.
    expect(chainAt(nodes, 950, 1340).map(sel)).toEqual([
      "html",
      "body",
      "#transcript",
      "#transcript > article:nth-of-type(9)",
      "#transcript > article:nth-of-type(9) > p",
      "#transcript > article:nth-of-type(9) code",
    ]);
    const top = nodes.findIndex((_, i) => sel({ i }) === "#toast > span");
    expect(ancestry(nodes, top).map(sel)).toEqual(["html", "body", "#toast", "#toast > span"]);
    expect(sel(step(ancestry(nodes, top), top, "parent"))).toBe("#toast");
  });
  it("zero-size rects are skipped as ancestors and never win a hit; a dangling parent is survived", () => {
    const n: PickNode[] = [
      [0, 0, 0, 100, 100, -1, "div", "", "", 0, 0],
      [1, 10, 10, 0, 0, 0, "div", "", "", 0, 0], // INFO: A display:contents wrapper has no box.
      [2, 10, 10, 20, 20, 1, "div", "", "", 0, 0],
      [3, 50, 50, 5, 5, 99, "div", "", "", 0, 0], // INFO: A parent index absent from the dump.
    ];
    expect(ancestry(n, 2).map((r) => r.i)).toEqual([0, 2]);
    expect(ancestry(n, 3).map((r) => r.i)).toEqual([3]);
    expect(hitTest(n.slice(0, 2), 10, 10)!.i).toBe(0);
    // REASON: A child as big as its parent wins the hit-test regardless of row order.
    const same: PickNode[] = [[0, 0, 0, 9, 9, -1, "div", "", "", 0, 0], [1, 0, 0, 9, 9, 0, "a", "", "", 0, 0]];
    expect([hitTest(same, 5, 5)!.i, hitTest([...same].reverse(), 5, 5)!.i]).toEqual([1, 1]);
  });
});

describe("V4: the page changed", () => {
  it("by scroll between dump and screenshot, or by the pick's rect (1px tolerance)", () => {
    expect(isStale(cases["page-dpr2-scrolled"]!.capture, cases["page-dpr2-scrolled"]!.scrollAfter)).toBe(false);
    expect(isStale(cases["page-dpr1-stale"]!.capture, cases["page-dpr1-stale"]!.scrollAfter)).toBe(true);
    expect(rectMoved({ x: 10, y: 10, w: 50, h: 20 }, { x: 10.5, y: 11, w: 50, h: 20 })).toBe(false);
    expect(rectMoved({ x: 10, y: 10, w: 50, h: 20 }, { x: 10, y: 40, w: 50, h: 20 })).toBe(true);
    expect(rectMoved(null, { x: 0, y: 0, w: 1, h: 1 })).toBe(false);
  });
});

describe("tag (F1 read-only label, F4 clamping)", () => {
  it("the tag column survives the hit-test and ancestry; the label is tag · rounded W×H", () => {
    const tagged: PickNode[] = [
      [0, 0, 0, 100, 100, -1, "html", "", "", 0, 0],
      [1, 10, 10, 50.4, 19.6, 0, "button", "", "", 0, 0],
    ];
    expect(rectOf(tagged[1]!)).toEqual({ i: 1, x: 10, y: 10, w: 50.4, h: 19.6, tag: "button" });
    const hit = hitTest(tagged, 20, 20)!;
    expect(tagLabel(hit.tag, hit)).toBe("button · 50×20");
    expect(ancestry(tagged, 1).map((r) => r.tag)).toEqual(["html", "button"]);
  });
  it("placeTag: above the box, below it at the top edge, clamped to the area", () => {
    type Box = { left: number; top: number; width: number; height: number };
    eachCase<[Box, { left: number; top: number }]>({
      "room above": [{ left: 100, top: 100, width: 50, height: 20 }, { left: 100, top: 78 }],
      "top edge flips below": [{ left: 100, top: 5, width: 50, height: 20 }, { left: 100, top: 29 }],
      "right edge": [{ left: 480, top: 100, width: 20, height: 20 }, { left: 420, top: 78 }],
      "left edge": [{ left: -30, top: 100, width: 60, height: 20 }, { left: 0, top: 78 }],
      "box fills the area": [{ left: 0, top: 0, width: 500, height: 300 }, { left: 0, top: 282 }],
    }, ([box, at]) => expect(placeTag(box, { width: 80, height: 18 }, { width: 500, height: 300 })).toEqual(at));
  });
});

// INFO: Add to message (no screenshot) produces the header and Close-up line with notes in plain words.
const closeUp = (run: string, tail = "") => `${PICK_HEADER}\n- Close-up: for a picture of just this element, run: ${run}${tail}`;

describe("append strings", () => {
  it("each kind of selector gets its own note on the Close-up line", () => {
    type Input = Parameters<typeof appendNote>[0];
    const shadow = "#host >>> #inner";
    eachCase<[Input, string]>({
      "CSS, 1 match": [{ selector: '[data-testid="send"]', matchCount: 1 }, closeUp(`use-code-cli see '[data-testid="send"]'`)],
      "CSS, N>1 (P6) with pick-time N": [{ selector: "nav a", matchCount: 3 }, closeUp("use-code-cli see 'nav a'", " (matches 3 elements; first is used)")],
      "CSS, 0 + Add anyway (P1+P7)": [{ selector: "#send-btn", matchCount: 0, addAnyway: true }, closeUp("use-code-cli see '#send-btn'", " (no match when added)")],
      "@ref": [{ selector: "@e12" }, closeUp("use-code-cli see '@e12'", " (content only, no size check)")],
      "@ref keeps its own note when unreachable": [{ selector: "@e12", unreachable: true }, closeUp("use-code-cli see '@e12'", " (content only, no size check)")],
      "browser unreachable (P2+P7)": [{ selector: "#a", unreachable: true }, closeUp("use-code-cli see '#a'", " (not checked, browser unreachable)")],
      ">>> path, 1 match (§3f)": [{ selector: shadow, matchCount: 1 }, closeUp(`use-code-cli see '${shadow}'`)],
      "CSS, 2 matches is already a multi-match": [{ selector: "nav a", matchCount: 2 }, closeUp("use-code-cli see 'nav a'", " (matches 2 elements; first is used)")],
      ">>> path, N>1": [{ selector: shadow, matchCount: 3 }, closeUp(`use-code-cli see '${shadow}'`, " (matches 3 elements; first is used)")],
      "outer spaces trimmed, single quotes escaped for the shell": [{ selector: "  a[title='x']  " }, closeUp(`use-code-cli see 'a[title='\\''x'\\'']'`)],
    }, ([input, text]) => expect(pickMessage(input.selector, appendNote(input))).toBe(text));
  });
  it("appends at the end, prefixing \\n only when needed", () => {
    expect(appendText("", "L")).toBe("L");
    expect(appendText("hi", "L")).toBe("hi\nL");
    expect(appendText("hi\n", "L")).toBe("hi\nL");
  });
});

describe("selector classification", () => {
  it("@eN is a ref, >>> is a shadow path, anything else is CSS; only a ref is content-only", () => {
    eachCase<[string, ReturnType<typeof classify>]>({
      "ref": ["@e12", "ref"],
      "ref with spaces": [" @e3 ", "ref"],
      "@e without a number": ["@e", "css"],
      "CSS": ["#send", "css"],
      "shadow path": [" #host >>> a ", "shadow"],
    }, ([text, kind]) => expect(classify(text)).toBe(kind));
    // INFO: With the upstream resolver available, a >>> path measures like CSS.
    expect(resolverAvailable()).toBe(true);
    eachCase({ "CSS": "#send", "shadow path": "#host >>> #inner" }, (css) => {
      expect(kindBadgeLabel(css)).toEqual({ icon: "measurable", text: "Measurable · CSS" });
      expect(contentOnlyNotice(css)).toBeNull();
    });
    expect(contentOnlyNotice("@e12")).toContain("@ref captures carry no rect");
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
    expect(liveCountEligible({ ...ok, selector: "#host >>> #inner" })).toBe(true);
    expect(liveCountEligible({ ...ok, selector: "  " })).toBe(false);
    expect(liveCountEligible({ ...ok, selector: "@e12" })).toBe(false);
    expect(liveCountEligible({ ...ok, selector: "--x" })).toBe(false);
    expect(liveCountEligible({ ...ok, fromPick: true })).toBe(false);
    expect(liveCountEligible({ ...ok, browserDown: true })).toBe(false);
    expect(liveCountEligible({ ...ok, captureReady: false })).toBe(false);
  });
  it("announces picks per flow §5", () => {
    expect(pickedAnnouncement('[data-testid="send"]', 1)).toBe('Picked [data-testid="send"], measurable, 1 match.');
    expect(pickedAnnouncement("nav a", 3)).toBe("Picked nav a, measurable, 3 matches.");
    expect(pickedAnnouncement("@e4", 1)).toBe("Picked @e4, content only.");
    expect(pickedAnnouncement('[data-testid="send"]', 1, true)).toBe('Picked [data-testid="send"], measurable, 1 match, not verified.');
    expect(pickedAnnouncement("nav a", 3, true)).toBe("Picked nav a, measurable, 3 matches, not verified.");
  });
  it("§3f: without a resolver the >>> path still degrades honestly to content-only", () => {
    // INFO: Forcing resolverAvailable() false returns the content-only copy,
    // which is the fallback a future probe would hit.
    const flip = spyOn(model, "resolverAvailable").mockReturnValue(false);
    try {
      expect(kindBadgeLabel("#host >>> #inner")).toEqual({ icon: "content", text: "Content only · shadow" });
      expect(contentOnlyNotice("#host >>> #inner")).toContain("no size check");
      expect(pickedAnnouncement("#host >>> #inner", 1)).toBe("Picked #host >>> #inner, content only.");
      expect(pickMessage("#host >>> #inner", appendNote({ selector: "#host >>> #inner" }))).toBe(
        closeUp("use-code-cli see '#host >>> #inner'", " (content only, no size check, shadow DOM)"),
      );
      const ok = { fromPick: false, browserDown: false, captureReady: true };
      expect(liveCountEligible({ ...ok, selector: "#host >>> #inner" })).toBe(false);
      expect(liveCountEligible({ ...ok, selector: "#send" })).toBe(true);
    } finally {
      flip.mockRestore();
    }
  });
});

describe("capture verdict (see reconcile mirror) and error states", () => {
  const base = { path: "/u/see-1.png", url: "/my/api/upload-list/see-1.png", marker: "[image: /u/see-1.png]" };
  it("size verdict: match, mismatch, content only, or no size check", () => {
    const element = { ...base, mode: "element" as const, dpr: 2 };
    eachCase<[Parameters<typeof verdictOf>[0], object]>({
      "MATCH at a fractional x: the clip edges round, not the width (644..1089 = 445 CSS px)": [{ ...element, rect: { x: 643.6875, y: 10.75, width: 445.625, height: 20.5 }, pixels: { width: 890, height: 40 } }, { kind: "match", expected: { w: 890, h: 40 } }],
      "MISMATCH at the old round(width) size": [{ ...element, rect: { x: 643.6875, y: 10.75, width: 445.625, height: 20.5 }, pixels: { width: 892, height: 40 } }, { kind: "mismatch", expected: { w: 890, h: 40 }, got: { w: 892, h: 40 } }],
      "MATCH when the rounded edges times dpr equal the pixels": [{ ...element, rect: { x: 0, y: 0, width: 320.4, height: 44 }, pixels: { width: 640, height: 88 } }, { kind: "match" }],
      "MISMATCH otherwise": [{ ...element, rect: { x: 0, y: 0, width: 320, height: 44 }, pixels: { width: 640, height: 96 } }, { kind: "mismatch", expected: { w: 640, h: 88 }, got: { w: 640, h: 96 } }],
      "@ref": [{ ...base, mode: "element", selector: "@e1" }, { kind: "content" }],
      "page": [{ ...base, mode: "page" }, { kind: "page" }],
      "full": [{ ...base, mode: "full" }, { kind: "page" }],
    }, ([data, verdict]) => expect(verdictOf(data)).toMatchObject(verdict));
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
    // INFO: A timeout is its own state, not "Can't reach the browser."
    expect(errorView("timeout", "Operation timeout after 10000ms")).toEqual({
      state: "S8f",
      title: "The browser didn't respond in time.",
      detail: "Operation timeout after 10000ms",
      hint: "Try again (Retry or Rescan). If it keeps happening, bring the browser tab to the front first.",
    });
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

describe("preview view maths: display -> /zoom -> /fit -> doc", () => {
  const send = { x: 1028, y: 1840, w: 228, h: 56 };
  const zooms: Record<string, [CaptureMeta, PreviewView]> = {};
  for (const mode of ["page", "full"] as const) {
    for (const dpr of [1, 2, 3]) {
      for (const zoom of [1, 2, 4]) {
        for (const [scrollX, scrollY] of [[0, 0], [37, 410]] as const) {
          zooms[`${mode} dpr${dpr} zoom${zoom} scroll ${scrollX},${scrollY}`] = [cap(mode, dpr, 0, mode === "page" ? 1200 : 0), { fit: 988 / (1280 * dpr), zoom, scrollX, scrollY }];
        }
      }
    }
  }
  it("round trip doc -> view -> doc over mode × dpr × zoom × container scroll", () => {
    eachCase(zooms, ([c, v]) => {
      const img = docRectToImage(send, c);
      const at = imageToView(img.x + 1, img.y + 1, v);
      const doc = viewToDoc(at.vx, at.vy, v, c, { w: 1e6, h: 1e6 })!;
      expect(doc.x).toBeCloseTo(send.x + 1 / c.dpr, 9);
      expect(doc.y).toBeCloseTo(send.y + 1 / c.dpr, 9);
    });
  });
  it("a concrete zoomed + scrolled point maps to its doc point; off-image points are null", () => {
    // INFO: (display (500,160) + scroll (300,200)) / (0.5·2) = image (800,360) -> doc (400,1380).
    const v: PreviewView = { fit: 0.5, zoom: 2, scrollX: 300, scrollY: 200 };
    expect(viewToImage(500, 160, v)).toEqual({ px: 800, py: 360 });
    expect(viewToDoc(500, 160, v, cap("page", 2, 0, 1200), { w: 2560, h: 1600 })).toEqual({ x: 400, y: 1380 });
    const fit: PreviewView = { fit: 0.5, zoom: 1, scrollX: 0, scrollY: 0 };
    expect(viewToDoc(-1, 10, fit, cap("page", 2, 0, 0), { w: 2560, h: 1600 })).toBeNull();
    expect(viewToDoc(1280, 10, fit, cap("page", 2, 0, 0), { w: 2560, h: 1600 })).toBeNull();
  });
  it("zoomAt keeps the image point under the cursor fixed, clamps the zoom, and scroll at 0", () => {
    const v: PreviewView = { fit: 0.4, zoom: 1.5, scrollX: 120, scrollY: 60 };
    for (const next of [2, 4, 1.6]) { // INFO: Zooming out far enough hits scroll 0, which is clamped by design.
      const before = viewToImage(333, 211, v);
      const after = viewToImage(333, 211, zoomAt(v, next, 333, 211));
      expect(after.px).toBeCloseTo(before.px, 9);
      expect(after.py).toBeCloseTo(before.py, 9);
    }
    const near: PreviewView = { fit: 0.4, zoom: 2, scrollX: 10, scrollY: 0 };
    expect(zoomAt(near, 50, 0, 0).zoom).toBe(ZOOM_MAX);
    expect(zoomAt(near, 0.01, 400, 300)).toEqual({ fit: 0.4, zoom: ZOOM_MIN, scrollX: 0, scrollY: 0 });
    expect(clampZoom(NaN)).toBe(ZOOM_FIT);
    expect(clampZoom(0.5)).toBe(0.5); // INFO: Zoom below fit-to-width is allowed.
  });
  it("zoomStep walks round stops both ways, inside the range, also from a continuous wheel/pinch zoom", () => {
    const walk = (from: number, dir: 1 | -1, n: number) => {
      const seen: number[] = [];
      let z = from;
      for (let i = 0; i < n; i++) {
        z = zoomStep(z, dir);
        seen.push(Math.round(z * 100));
      }
      return seen;
    };
    expect(walk(ZOOM_FIT, -1, 6)).toEqual([75, 67, 50, 33, 25, 25]); // INFO: The 25% floor holds.
    expect(walk(ZOOM_FIT, 1, 8)).toEqual([125, 150, 200, 300, 400, 600, 800, 800]); // INFO: The 800% ceiling holds.
    expect(zoomStep(zoomStep(ZOOM_FIT, 1), -1)).toBe(ZOOM_FIT); // INFO: + then − is reversible.
    expect(zoomStep(2.72, 1)).toBe(3);
    expect(zoomStep(2.72, -1)).toBe(2);
    expect(zoomStep(0.9, -1)).toBeCloseTo(0.75, 10);
    expect(zoomStep(0.9, 1)).toBe(ZOOM_FIT);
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
    expect(nearestScroll(100, 900, 0, 400)).toBe(100); // INFO: Taller than the viewport, so it scrolls to its top edge.
    expect(nearestScroll(100, 50, 0, 0)).toBe(0);
  });
  it("what a capture leaves out: points outside its viewport, and a page capture of a longer document", () => {
    const c = cap("full", 1, 0, 1200);
    eachCase<[{ x: number; y: number }, boolean]>({
      "inside": [{ x: 10, y: 1500 }, false],
      "above": [{ x: 10, y: 100 }, true],
      "at the bottom edge": [{ x: 10, y: 2000 }, true],
      "at the right edge": [{ x: 1280, y: 1500 }, true],
    }, ([point, outside]) => expect(outsideViewport(c, point)).toBe(outside));
    expect(pageCutOff(cap("page", 2, 0, 0))).toBe(true); // INFO: A 2000px document exceeds the 800px viewport.
    expect(pageCutOff(cap("full", 2, 0, 0))).toBe(false);
    expect(pageCutOff({ ...cap("page", 1, 0, 0), doc: { w: 1280, h: 800 } })).toBe(false);
  });
});

describe("unverified picks (caption + announcement share one rule)", () => {
  const c = cap("full", 1, 0, 0);
  it("only an unverified, unadjusted click outside the capture viewport counts", () => {
    expect(pickUnverified({ verified: false, adjusted: false }, { x: 10, y: 1860 }, c)).toBe(true);
    expect(pickUnverified({ verified: false, adjusted: false }, { x: 10, y: 100 }, c)).toBe(false); // INFO: Inside the viewport, so an unverified pick has another reason.
    expect(pickUnverified({ verified: true, adjusted: false }, { x: 10, y: 1860 }, c)).toBe(false);
    expect(pickUnverified({ verified: false, adjusted: true }, { x: 10, y: 1860 }, c)).toBe(false);
    expect(pickUnverified({ verified: false, adjusted: false }, null, c)).toBe(false); // INFO: A Parent/Child step has no point to be outside the viewport.
    expect(pickUnverified({ verified: false, adjusted: false }, { x: 10, y: 1860 }, null)).toBe(false);
  });
});

describe("Element list (§3c)", () => {
  // INFO: Page capture: viewport 1280×800 scrolled to y=1000, so in view = y 1000..1800.
  const cap = { mode: "page" as const, dpr: 2, scroll: { x: 0, y: 1000 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 4000 } };
  const full = { ...cap, mode: "full" as const };
  const L: PickNode[] = [
    [0, 0, 0, 1280, 4000, -1, "body", "body", "", 0, 0],
    [1, 0, 1000, 1280, 56, 0, "header", "banner", "", 0, 0],
    [2, 20, 1010, 80, 20, 1, "a", "link", "Sessions", NODE_FLAG_TESTID, 0],
    [3, 0, 1060, 1280, 640, 0, "main", "main", "", 0, 0],
    [4, 20, 1070, 640, 32, 3, "h2", "heading", "Chat", 0, 0],
    [5, 20, 1110, 300, 44, 3, "div", "div", "plain text", 0, 0],
    [6, 20, 1160, 300, 44, 3, "div", "div", "has id", NODE_FLAG_STABLE_ID, 0],
    [7, 340, 1160, 320, 44, 3, "button", "button", "Send", NODE_FLAG_TESTID, 0],
    [8, 0, 3800, 1280, 120, 0, "footer", "contentinfo", "", 0, 0],
    [9, 20, 3820, 64, 20, 8, "a", "link", "Privacy", 0, 0],
  ];
  const opt = (items: ListItem[]) => items.filter((it) => it.kind === "option") as Extract<ListItem, { kind: "option" }>[];

  it("interesting = interactive role, data-testid, stable #id, heading or landmark", () => {
    expect(L.filter(isInteresting).map((n) => n[0])).toEqual([1, 2, 3, 4, 6, 7, 8, 9]);
  });
  it("in view = the rect intersects the viewport rect at capture time", () => {
    expect(inViewAtCapture(L[7]!, cap)).toBe(true);
    expect(inViewAtCapture(L[9]!, cap)).toBe(false);
    expect(inViewAtCapture([0, 0, 900, 10, 101, -1, "div", "", "", 0, 0], cap)).toBe(true); // INFO: Straddles the top edge.
    expect(inViewAtCapture([0, 0, 900, 10, 100, -1, "div", "", "", 0, 0], cap)).toBe(false); // INFO: Ends exactly at the top edge.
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
  it("cap notices, empty state and the live-region text", () => {
    const capped = { total: 6012, options: new Array(2000), capped: true };
    expect(listCapNotice(capped, false)).toBe("Showing the first 2,000 of 6,012 matching elements. Type a selector, or pick on the page, to reach the rest.");
    expect(listCapNotice({ ...capped, total: 24031 }, true)).toBe("Showing the first 2,000 of 24,031 elements. Turn off Show all, type a selector, or pick on the page, to reach the rest.");
    expect(listAnnouncement(capped, false)).toBe(listCapNotice(capped, false));
    expect(listAnnouncement({ total: 48, options: new Array(48), capped: false }, false)).toBe("48 elements listed.");
    expect(listAnnouncement({ total: 1, options: new Array(1), capped: false }, false)).toBe("1 element listed.");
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
  it("§3j matchesQuery: normalised, multi-term AND in any order, substring not prefix, tag, group row, empty", () => {
    const terms = (q: string) => queryTerms(q);
    // INFO: Case and whitespace are normalised on both sides.
    expect(matchesQuery(L[7]!, terms("  SENd   "))).toBe(true);
    expect(queryTerms("  Send   BTN ")).toEqual(["send", "btn"]);
    expect(queryTerms("   ")).toEqual([]);
    // INFO: Multi-term AND in any order, each a substring anywhere.
    const btn = [100, 0, 0, 10, 10, -1, "button", "button", "Send message", 0, 0] as PickNode;
    expect(matchesQuery(btn, terms("message send"))).toBe(true);
    expect(matchesQuery(btn, terms("send zzz"))).toBe(false);
    // INFO: Substring, not prefix: "end" matches inside "Send".
    expect(matchesQuery(btn, terms("end"))).toBe(true);
    // INFO: The tag name is searchable.
    expect(matchesQuery(btn, terms("button"))).toBe(true);
    expect(matchesQuery(btn, terms("a"))).toBe(true);
    // INFO: A group row matches on its own name (heading 2, Chat).
    expect(matchesQuery(L[4]!, terms("heading"))).toBe(true);
    expect(matchesQuery(L[4]!, terms("chat"))).toBe(true);
    // INFO: The selector and element id are not searched; node[6] is the tag, nothing else.
    expect(matchesQuery([100, 0, 0, 10, 10, -1, "div", "div", "", 0, 0] as PickNode, terms("#app"))).toBe(false);
    // INFO: An empty query matches everything.
    expect(matchesQuery(btn, [])).toBe(true);
  });
  it("§3j buildList: filter after interesting, before the split; total post-filter; cap after; headers only with survivors", () => {
    // INFO: "Send" survives in view and "Privacy" in rest; both are interesting.
    const m = buildList(L, full, false, 2000, "send");
    expect(m.options.map((o) => o.i)).toEqual([7]);
    expect(m.total).toBe(1);
    expect(m.items.filter((it) => it.kind === "section").map((it) => (it as { section: string }).section)).toEqual(["view"]);
    // INFO: A rest match still lands in Rest of the page.
    const r = buildList(L, full, false, 2000, "privacy");
    expect(r.items.map((it) => (it.kind === "section" ? it.section : it.i))).toEqual(["rest", 9]);
    expect(r.total).toBe(1);
    // INFO: An empty query keeps the current behaviour byte-identical.
    expect(buildList(L, full, false, 7, "")).toEqual(buildList(L, full, false, 7));
    // INFO: A group row survives on its own match without its children.
    const group = buildList(L, full, false, 2000, "main");
    expect(group.options.map((o) => [o.i, o.group])).toEqual([[3, true]]);
    // INFO: The cap counts rows after the filter.
    const capped = buildList(L, cap, true, 1, "div");
    expect([capped.total, capped.options.length, capped.capped]).toEqual([2, 1, true]);
    // INFO: The interesting filter runs first, so with showAll=false the plain "div" is not searched.
    expect(buildList(L, cap, false, 2000, "plain").options).toEqual([]);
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
    // INFO: Clipped to the viewport: body spans 0..4000, its visible part is 1000..1800.
    expect(listPickRequest(L[0]!, cap)).toEqual({ i: 0, keep: true, x: 640, y: 1400 });
    expect(listPickRequest(L[9]!, cap)).toEqual({ i: 9, keep: true });
  });
  it("card captions: covered, outside or verified; and the open shadow host (OQ-9 stage 1)", () => {
    expect(listPickCaption(false, true)).toBe("Not verified (another element is on top)");
    expect(listPickCaption(false, false)).toBe("Not verified (outside the visible area)");
    expect(listPickCaption(true, true)).toBeNull();
    expect(shadowHostCaption({ shadowHost: true })).toBe(SHADOW_HOST_CAPTION);
    expect(shadowHostCaption({})).toBeNull();
  });
});

describe("Element list preview crop (§3d)", () => {
  const cap = { mode: "page" as const, dpr: 2, scroll: { x: 0, y: 1000 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 4000 } };
  const img = { w: 2560, h: 1600 };
  const pane = PREVIEW_BOX.dialog;
  const crop = (r: { x: number; y: number; w: number; h: number }, c: any = cap, i = img, p: { w: number; h: number } = pane) => previewCrop(r, c, i, p) as any;

  it("element + 24px context, fitted to 256×160 and centred: page maths (rect − scroll)·dpr, full rect·dpr", () => {
    const c = crop({ x: 340, y: 1160, w: 320, h: 44 });
    // INFO: context 368×100 CSS px -> 256/368 pane px per CSS px -> /dpr per image px.
    expect(c.kind).toBe("crop");
    expect(c.scale).toBeCloseTo(256 / 368 / 2, 6);
    expect(c.box.width).toBeCloseTo((320 * 256) / 368, 6);
    expect(c.box.left + c.box.width / 2).toBeCloseTo(128, 6);
    expect(c.box.top + c.box.height / 2).toBeCloseTo(80, 6);
    // INFO: From the image's origin: element image x = 680 -> 680·scale + tx = box.left.
    expect(680 * c.scale + c.tx).toBeCloseTo(c.box.left, 6);
    expect(c.clipped).toEqual({ top: false, right: false, bottom: false, left: false });
    const f = crop({ x: 20, y: 3820, w: 64, h: 20 }, { ...cap, mode: "full" as const }, { w: 2560, h: 8000 });
    expect((20 * 2 + 64) * f.scale + f.tx).toBeCloseTo(128, 6);
    expect((3820 * 2 + 20) * f.scale + f.ty).toBeCloseTo(80, 6);
  });
  it("small elements get the 160×100 minimum box; nothing is upscaled past 2×", () => {
    expect(crop({ x: 100, y: 1100, w: 10, h: 10 }).scale * 2).toBeCloseTo(1.6, 6);
    expect(crop({ x: 100, y: 1100, w: 10, h: 10 }, cap, img, { w: 1000, h: 1000 }).scale * 2).toBe(2);
  });
  it("no size, entirely outside the image, and clipped (dashed sides) cases", () => {
    expect(crop({ x: 10, y: 1100, w: 0, h: 30 })).toEqual({ kind: "nosize" });
    expect(crop({ x: 10, y: 2500, w: 80, h: 30 })).toEqual({ kind: "outside" });
    const body = crop({ x: 0, y: 0, w: 1280, h: 4000 });
    expect(body.clipped).toEqual({ top: true, right: false, bottom: true, left: false });
    // INFO: Only the visible part (the whole 1280×800 viewport) is fitted and outlined.
    expect(body.box.width / body.box.height).toBeCloseTo(1280 / 800, 6);
  });
  it("location strip: element tick and the original viewport box as % of the document", () => {
    expect(locationStrip({ y: 3800, h: 120 }, cap)).toEqual({ tick: 96.5, viewport: { top: 25, height: 20 } });
    expect(locationStrip({ y: 5000, h: 10 }, cap).tick).toBe(100);
  });
});

it("the file's own size decides what a list preview can show: a part the capture left out is not drawn", () => {
  const cap = { mode: "full" as const, dpr: 2, scroll: { x: 0, y: 0 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 10_000 } };
  const kind = (y: number, size: object) => previewCrop({ x: 100, y, w: 200, h: 40 }, cap, captureImageSize({ ...cap, ...size }), PREVIEW_BOX.dialog).kind;
  const cut = { width: 2560, height: 16_384 };
  expect([kind(8000, cut), kind(9000, cut)]).toEqual(["crop", "outside"]);
  // INFO: A tall picture that is whole shows every part, and so does one of unknown size.
  expect([kind(9000, { width: 2560, height: 20_000 }), kind(9000, {})]).toEqual(["crop", "crop"]);
});

describe("context image plan (§1b)", () => {
  const vp = { w: 1280, h: 800 };
  const pageCap: ContextCap = { mode: "page", dpr: 2, scroll: { x: 0, y: 1200 }, viewport: vp, doc: { w: 1280, h: 2000 } };
  const fullCap: ContextCap = { mode: "full", dpr: 2, scroll: { x: 0, y: 400 }, viewport: vp, doc: { w: 1280, h: 6000 } };
  const pageImg = { w: 2560, h: 1600 };
  const fullImg = { w: 2560, h: 12000 };
  const send = { rect: { x: 1060, y: 1852, w: 164, h: 32 }, selector: '[data-testid="send"]' };

  it("page capture: the whole capture at 1× CSS px, the picked rect boxed relative to the scroll; a rect outside it gets no box", () => {
    const plan = contextPlan(pageCap, pageImg, send);
    expect(plan.src).toEqual({ x: 0, y: 0, w: 2560, h: 1600 });
    expect(plan.out).toEqual({ w: 1280, h: 800 });
    expect(plan.box).toEqual({ left: 1060, top: 652, width: 164, height: 32 });
    expect(plan.label).toBe('[data-testid="send"]');
    const above = contextPlan(pageCap, pageImg, { rect: { x: 0, y: 100, w: 50, h: 20 }, selector: "#above" });
    expect([above.box, above.label]).toEqual([null, null]);
  });

  it("full capture: a viewport window centred on the element, clamped to the document, grown and capped for a tall one", () => {
    type Plan = ReturnType<typeof contextPlan>;
    eachCase<[{ x: number; y: number; w: number; h: number }, Partial<Plan>]>({
      // INFO: centre 3050 - 400 = 2650, then ×2 for image px.
      "centred": [{ x: 100, y: 3000, w: 200, h: 100 }, { src: { x: 0, y: 5300, w: 2560, h: 1600 }, out: { w: 1280, h: 800 }, box: { left: 100, top: 350, width: 200, height: 100 } }],
      "document top": [{ x: 0, y: 10, w: 50, h: 20 }, { src: { x: 0, y: 0, w: 2560, h: 1600 } }],
      "document bottom": [{ x: 0, y: 5990, w: 50, h: 10 }, { src: { x: 0, y: (6000 - 800) * 2, w: 2560, h: 1600 } }],
      // INFO: A 1280×1200 long edge is within the cap, so it stays at 1× CSS px.
      "tall element grows the window": [{ x: 0, y: 1000, w: 1280, h: 1200 }, { src: { x: 0, y: 2000, w: 2560, h: 2400 }, out: { w: 1280, h: 1200 }, box: { left: 0, top: 0, width: 1280, height: 1200 } }],
    }, ([rect, plan]) => expect(contextPlan(fullCap, fullImg, { rect, selector: "#a" })).toMatchObject(plan));
    // INFO: Taller than the cap: a capped, top-aligned window.
    const huge = contextPlan(fullCap, fullImg, { rect: { x: 0, y: 1000, w: 1280, h: 3000 }, selector: "#huge" });
    expect([huge.src.y, huge.src.h, Math.max(huge.out.w, huge.out.h), huge.box!.top]).toEqual([2000, CONTEXT_MAX_EDGE * 2, CONTEXT_MAX_EDGE, 0]);
  });

  it("full capture of a page wider than the window: it moves sideways only for an element that is not wholly in it", () => {
    const wide = (x: number): ContextCap => ({ ...fullCap, scroll: { x, y: 400 }, doc: { w: 3000, h: 6000 } });
    const plan = (scrollX: number, x: number, w: number) => {
      const p = contextPlan(wide(scrollX), { w: 6000, h: 12000 }, { rect: { x, y: 3000, w, h: 100 }, selector: "#a" });
      return [p.src.x / 2, p.out.w, p.box?.left, p.shows];
    };
    // INFO: [scrollX, x, w] -> [window's left, its width, the box's left, shows].
    eachCase<[[number, number, number], ReturnType<typeof plan>]>({
      "wholly in it: stays": [[0, 100, 200], [0, 1280, 100, "around"]],
      "at its very edge: stays": [[300, 1380, 200], [300, 1280, 1080, "around"]],
      "one px over the edge: centred": [[300, 1381, 200], [841, 1280, 540, "around"]],
      "further right: centred": [[0, 1500, 200], [960, 1280, 540, "around"]],
      "further left: centred": [[1700, 900, 200], [360, 1280, 540, "around"]],
      "near the page's right edge: clamped": [[0, 2900, 100], [1720, 1280, 1180, "around"]],
      "near the page's left edge: clamped": [[1700, 10, 100], [0, 1280, 10, "around"]],
      "wider than the window: it grows": [[0, 1000, 1500], [1000, 1500, 0, "around"]],
      "wider than it can grow: from the element's left": [[0, 500, 2400], [500, CONTEXT_MAX_EDGE, 0, "part"]],
    }, ([args, want]) => expect(plan(...args)).toEqual(want));
  });

  it("says what the picture really shows: the whole page, the part around the element, a part of it, or not the element", () => {
    const small: ContextCap = { ...fullCap, scroll: { x: 0, y: 0 }, doc: { w: 1280, h: 800 } };
    const at = (x: number, y: number, w = 200, h = 40) => ({ x, y, w, h });
    eachCase<[ContextCap, { w: number; h: number }, ReturnType<typeof at>, ReturnType<typeof contextPlan>["shows"]]>({
      "full, page fits the window": [small, pageImg, at(100, 100), "page"],
      "page capture of a page that fits": [{ ...small, mode: "page" }, pageImg, at(100, 100), "page"],
      "full, long page": [fullCap, fullImg, at(100, 3000), "around"],
      "page capture of a long page": [pageCap, pageImg, at(100, 1300), "around"],
      "taller than the window can grow": [fullCap, fullImg, at(0, 1000, 1280, 3000), "part"],
      "runs out of the visible part": [pageCap, pageImg, at(0, 1100, 200, 200), "part"],
      "outside the visible part": [pageCap, pageImg, at(0, 100), null],
      "below where the tool cut the picture": [fullCap, { w: 2560, h: 8000 }, at(100, 5000), null],
      "cut through the element": [fullCap, { w: 2560, h: 8000 }, at(100, 3980), "part"],
      "further right than the window": [{ ...fullCap, doc: { w: 3000, h: 6000 } }, { w: 6000, h: 12000 }, at(2000, 3000), "around"],
      "left of the page": [{ ...fullCap, doc: { w: 3000, h: 6000 } }, { w: 6000, h: 12000 }, at(-9999, 3000), null],
      "no size": [fullCap, fullImg, at(100, 3000, 0, 0), null],
    }, ([cap, img, rect, shows]) => {
      const plan = contextPlan(cap, img, { rect, selector: "#a" });
      expect([plan.shows, plan.box === null, plan.label]).toEqual([shows, shows === null, shows && "#a"]);
    });
  });

  it("a typed selector's position counts only where the scan has an element, 1px apart at most", () => {
    const scan = [[7, 100, 3000, 200, 40, -1, "button", "", "", 0, 0]] as any;
    eachCase<[Parameters<typeof placeInScan>[0], number | null]>({
      "the same place": [{ x: 100, y: 3000, w: 200, h: 40 }, 3000],
      "rounded another way": [{ x: 101, y: 2999, w: 200, h: 41 }, 3000],
      "moved since the scan": [{ x: 100, y: 3300, w: 200, h: 40 }, null],
      "no match": [undefined, null],
    }, ([rect, y]) => expect(placeInScan(rect, scan)?.y ?? null).toBe(y));
  });

  it("label: at most 40 chars, the 40th an ellipsis when cut", () => {
    expect(contextLabel("#short")).toBe("#short");
    const long = "main > section:nth-of-type(3) > div.card > button.primary";
    expect(contextLabel(long)).toHaveLength(40);
    expect(contextLabel(long)).toBe(`${long.slice(0, 39)}…`);
    expect(contextLabel("x".repeat(40))).toBe("x".repeat(40));
  });

});

describe("advisory boxes over the still (OQ-25 §3a.2 D1)", () => {
  // INFO: The fixture capture: dpr 2, scrolled to y=1200, viewport 1280×800 => image 2560×1600.
  const cap: ContextCap = { mode: "page", dpr: 2, scroll: { x: 0, y: 1200 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
  const img = { w: 2560, h: 1600 };
  const scale = 0.5; // INFO: The test DOM shows the image at half its pixel size.
  const boxes = (rects: Array<{ x: number; y: number; w: number; h: number }> | null, over: Partial<Parameters<typeof advisoryBoxes>[0]> = {}) =>
    advisoryBoxes({ rects, capture: cap, scale, image: img, picked: false, hover: false, ...over });

  it("one box per on-image match, in order, at (rect − scroll)·dpr·scale in display px", () => {
    type Rect = { x: number; y: number; w: number; h: number };
    const on = { x: 0, y: 1200, w: 100, h: 40 };
    const onBox = { left: 0, top: 0, width: 100, height: 40 };
    eachCase<[Rect[], ReturnType<typeof boxes>]>({
      // INFO: doc (1060,1852) -> image (2120,1304) -> display (1060,652) at scale 0.5.
      "N=1": [[{ x: 1060, y: 1852, w: 164, h: 32 }], [{ left: 1060, top: 652, width: 164, height: 32 }]],
      "N>1, no rank": [[on, { ...on, y: 1250 }, { ...on, y: 1300 }], [onBox, { ...onBox, top: 50 }, { ...onBox, top: 100 }]],
      "off the image above and below: only the sibling draws": [[{ ...on, y: 100 }, on, { ...on, y: 5000 }], [onBox]],
      "none on the image": [[{ ...on, y: 10 }, { ...on, y: 9000 }], []],
      // INFO: Straddles the left edge and the bottom one (image h=1600 => doc y 2000).
      "partly visible is clipped, not dropped": [[{ x: -50, y: 1900, w: 100, h: 200 }], [{ left: 0, top: 700, width: 50, height: 100 }]],
      "an empty rect among others": [[{ x: 0, y: 1200, w: 0, h: 0 }, on], [onBox]],
    }, ([rects, drawn]) => expect(boxes(rects)).toEqual(drawn));
  });

  it("guards: nothing while picked, hovering, no capture, no scale or fresh (empty rects)", () => {
    const one = [{ x: 0, y: 1200, w: 100, h: 40 }];
    expect(boxes(one, { picked: true })).toEqual([]);
    expect(boxes(one, { hover: true })).toEqual([]);
    expect(boxes(one, { capture: null })).toEqual([]);
    expect(boxes(one, { scale: 0 })).toEqual([]);
    expect(boxes(null)).toEqual([]);
    expect(boxes([])).toEqual([]);
    // INFO: With no image measured yet, nothing can be placed.
    expect(boxes(one, { image: { w: 0, h: 0 } })).toEqual([]);
  });

  it("+N more is cap-driven only: the count above the cap names what was dropped", () => {
    expect(capMoreText(57, 50)).toBe("+7 more");
    expect(capMoreText(57)).toBe("+7 more"); // INFO: The default cap is ADVISORY_BOX_CAP (50) from lib/see-pick.
    expect(capMoreText(50, 50)).toBe("");
    expect(capMoreText(1, 50)).toBe("");
  });
});

describe("OQ-26 page context: sanitize + segment + pickMessage assembly", () => {
  it("sanitizePageUrl: strips credentials, control characters and backticks; keeps query and hash", () => {
    expect(sanitizePageUrl("https://alice:secret@example.com:8443/orders/42?tab=items&sort=asc#frag")).toBe(
      "https://example.com:8443/orders/42?tab=items&sort=asc#frag",
    );
    const out = sanitizePageUrl("  https://example.com/a`b \n c  ");
    expect(out).not.toMatch(/[`\u0000-\u001f]|  /);
    expect(new URL(out).hostname).toBe("example.com");
    eachCase<string | null | undefined>({ "undefined": undefined, "null": null, "blank": "   " }, (raw) => expect(sanitizePageUrl(raw)).toBe(""));
    expect(sanitizeContextText("POST  /a`b\n\t c\u0007")).toBe("POST /a b c");
  });

  it("page context names only what is known, never a guessed method or URL", () => {
    eachCase<[Parameters<typeof formatPageRequest>[0], string]>({
      "form": [{ method: "POST", target: "https://example.com/checkout?x=1" }, "POST https://example.com/checkout?x=1"],
      "no request": [null, ""],
      "undefined request": [undefined, ""],
      "empty request": [{}, ""],
      "method without a target": [{ method: "POST" }, "POST (target unknown)"],
    }, ([request, text]) => expect(formatPageRequest(request)).toBe(text));
    const pageUrl = "https://example.com/cart?x=1";
    eachCase<[Parameters<typeof pageContextSegment>[0], string]>({
      "URL and request": [{ pageUrl, pageRequest: { method: "POST", target: "/pay" } }, `at ${pageUrl} · POST /pay`],
      "URL only": [{ pageUrl, pageRequest: null }, `at ${pageUrl}`],
      "no capture URL": [{ pageUrl: undefined, pageRequest: { method: "GET", target: "/" } }, ""],
      "nothing": [{}, ""],
    }, ([context, text]) => expect(pageContextSegment(context)).toBe(text));
    eachCase<[Parameters<typeof pageLine>[0], string]>({
      "tab and request": [{ pageUrl, pageRequest: { method: "POST", target: "/pay" }, tab: 2 }, `- Page: ${pageUrl} (browser tab 2), request: POST /pay`],
      "URL only": [{ pageUrl, pageRequest: null }, `- Page: ${pageUrl}`],
      "no URL": [{ pageUrl: "" }, ""],
    }, ([context, text]) => expect(pageLine(context)).toBe(text));
  });

  const SHOT_CLOSE = "- Close-up: the screenshot shows the part of the page around the element, which is boxed. For a close-up of just this element, run: ";

  it("the pick block is exactly its known lines: Screenshot, Close-up, Page, Source", () => {
    type Context = Parameters<typeof pickMessage>[2];
    const pageUrl = "http://localhost:3000/my/project/%2FVolumes";
    const source = "/repo/src/web/my/project/[name]/";
    const shot = "/tmp/u/ctx-1.jpg";
    const shotLine = `- Screenshot: [image: ${shot}]`;
    const run = (command: string) => `${SHOT_CLOSE}use-code-cli see ${command}`;
    eachCase<[Context, string | null, string[]]>({
      "screenshot, URL and tab": [{ pageUrl, tab: 2 }, shot, [shotLine, run("--tab 2 '#x'"), `- Page: ${pageUrl} (browser tab 2)`]],
      "with a source folder": [{ pageUrl, tab: 2, source }, shot, [shotLine, run("--tab 2 '#x'"), `- Page: ${pageUrl} (browser tab 2)`, `- Source: ${source}`]],
      "no screenshot": [{ pageUrl, tab: 2 }, null, ["- Close-up: for a picture of just this element, run: use-code-cli see --tab 2 '#x'", `- Page: ${pageUrl} (browser tab 2)`]],
      "no URL: no Page or Source line, the tab stays in the command": [{ pageUrl: "   ", tab: 2, source }, shot, [shotLine, run("--tab 2 '#x'")]],
      "undefined URL": [{ pageUrl: undefined, tab: 2 }, shot, [shotLine, run("--tab 2 '#x'")]],
      "no tab: never guessed": [{ pageUrl, tab: null }, shot, [shotLine, run("'#x'"), `- Page: ${pageUrl}`]],
      "blank source folder": [{ pageUrl, source: "   " }, shot, [shotLine, run("'#x'"), `- Page: ${pageUrl}`]],
    }, ([context, image, lines]) => expect(pickMessage("#x", { kind: "none" }, context, image ? { path: image, shows: "around" } : null).split("\n")).toEqual(["Picked element (from the selector picker):", ...lines]));
    const says = (shows: "page" | "part") => pickMessage("#x", { kind: "none" }, null, { path: shot, shows }).split("\n")[2];
    expect(says("page")).toBe("- Close-up: the screenshot is the whole page, with the element boxed. For a close-up of just this element, run: use-code-cli see '#x'");
    expect(says("part")).toBe("- Close-up: the screenshot shows only a part of the element, which is boxed. For a close-up of just this element, run: use-code-cli see '#x'");
    expect(sourceLine("/a`b\nc/")).toBe("- Source: /a b c/");
  });

  it("Copy command (runLine) is a plain shell command with a # comment, never the source folder", () => {
    expect(runLine("#btn", { kind: "none" }, { pageUrl: "https://example.com/app?tab=1", pageRequest: { method: "GET", target: "https://example.com/app?tab=1" } }))
      .toBe("use-code-cli see '#btn'  # at https://example.com/app?tab=1 · GET https://example.com/app?tab=1");
    expect(runLine("[data-testid='send']", { kind: "multi", count: 3 }, { pageUrl: "https://example.com/form", pageRequest: { method: "POST", target: "https://example.com/submit" } }))
      .toBe("use-code-cli see '[data-testid='\\''send'\\'']'  # matches 3 elements; first is used · at https://example.com/form · POST https://example.com/submit");
    expect(runLine("#x", { kind: "ref" }, { pageUrl: "https://example.com/x", pageRequest: null }))
      .toBe("use-code-cli see '#x'  # content only: no size check · at https://example.com/x");
    expect(runLine("#x", { kind: "none" }, null)).toBe("use-code-cli see '#x'");
    expect(runLine("#btn", { kind: "multi", count: 3 }, { pageUrl: "https://example.com/a", tab: 2 }))
      .toBe("use-code-cli see --tab 2 '#btn'  # matches 3 elements; first is used · at https://example.com/a");
    expect(runLine("#btn", { kind: "none" }, { tab: 3 })).toBe("use-code-cli see --tab 3 '#btn'");
    expect(runLine("  #x  ", { kind: "none" }, { pageUrl: "https://example.com/a", tab: 2, source: "/repo/src/web/my/tunnel/" }))
      .toBe("use-code-cli see --tab 2 '#x'  # at https://example.com/a");
  });

  it("pickMessage sanitizes backticks/control chars in context (no injection, no stray lines)", () => {
    const text = pickMessage("#x", { kind: "none" }, { pageUrl: "https://ex.com/a`b", pageRequest: { method: "GE`T", target: "/t`ar\nget" } });
    expect(text).not.toContain("`");
    expect(text).not.toMatch(/[\r\t\u0000]/);
    // INFO: Exactly the header, Close-up and Page lines; the newline in the target added no line.
    expect(text.split("\n")).toHaveLength(3);
    expect(text).toContain(", request: GE T /t ar get");
    expect(text).toMatch(/- Page: https:\/\/ex\.com\/a(%20| )?b/);
    // INFO: Nothing in the block reads as a chat shell command.
    expect(text.split("\n").filter((line) => line.startsWith("!"))).toEqual([]);
  });

  it("markerLine: the block of each capture mode", () => {
    type Input = Parameters<typeof markerLine>[1];
    const image = "[image: /u/p.png]";
    const pageUrl = "https://example.com/docs?a=1#x";
    const source = "/repo/src/web/my/tunnel/";
    eachCase<[string, Input, string[]]>({
      "page": [image, { mode: "page", pageUrl }, ["Page capture (from the selector picker):", `- Screenshot: ${image}`, `- Page: ${pageUrl}`]],
      "full, with a source folder": [image, { mode: "full", pageUrl, source }, ["Full-page capture (from the selector picker):", `- Screenshot: ${image}`, `- Page: ${pageUrl}`, `- Source: ${source}`]],
      "blank URL: no Page or Source line": [image, { mode: "page", pageUrl: "   ", source }, ["Page capture (from the selector picker):", `- Screenshot: ${image}`]],
      // INFO: The image is not the page: no Page or Source line, but instructions for reading it.
      "element": [image, { mode: "element", pageUrl, source }, ["Element capture (from the selector picker):", `- Screenshot: ${image}`, "- Reading the image: if you cannot see images, run: use-code-cli see --file '/u/p.png'"]],
      "element, marker without a path": ["not a marker", { mode: "element" }, ["Element capture (from the selector picker):", "- Screenshot: not a marker"]],
      "desktop is a mode of its own": [image, { mode: "desktop" }, ["Desktop capture (from the selector picker):", `- Image: ${image}`]],
      "no input": [image, undefined, [image]],
      "credentials stripped": [image, { mode: "page", pageUrl: "https://alice:secret@example.com/a" }, ["Page capture (from the selector picker):", `- Screenshot: ${image}`, "- Page: https://example.com/a"]],
    }, ([marker, input, lines]) => expect(markerLine(marker, input).split("\n")).toEqual(lines));
  });
});

describe("railOverflow (§3g mobile rail, §4a)", () => {
  const o = model.railOverflow;

  it("names the side that still hides content; none while the rail fits", () => {
    eachCase<[number, number, number, ReturnType<typeof o>]>({
      "fits": [260, 260, 0, "none"],
      "1px tolerance for fractional widths": [261, 260, 0, "none"],
      "before layout": [0, 0, 0, "none"],
      // INFO: The spec's measurement: 965px of rail in a 260px window.
      "at the start": [965, 260, 1, "end"],
      "in the middle": [965, 260, 200, "both"],
      "at the end": [965, 260, 705, "start"],
      "over-scroll (rubber band)": [965, 260, 720, "start"],
    }, ([scrollWidth, clientWidth, scrollLeft, side]) => expect(o(scrollWidth, clientWidth, scrollLeft)).toBe(side));
  });
});

describe("browser tab selector copy (§3h)", () => {
  const rows = [
    { index: 2, titleFragment: "my/session/abc", focused: true },
    { index: 3, titleFragment: "Example", focused: false },
  ];
  type Rows = Parameters<typeof model.tabChipRow>[0];
  type Pin = Parameters<typeof model.tabChipRow>[1];
  const label = (list: Rows, pin: Pin) => model.tabChipLabel(list, model.tabChipRow(list, pin));
  const text = (list: Rows, pin: Pin, desktop: boolean) => model.tabChipText(model.tabChipRow(list, pin), desktop);

  it("a captured tab that is not in the list is named without a total", () => {
    const gone = { index: 5, titleFragment: "Closed", focused: false };
    expect(model.tabChipLabel(rows, gone)).toBe("Browser tab: tab 5");
    expect(model.tabChipLabel([], gone)).toBe("Browser tab: tab 5");
    expect(model.tabChipText(gone, true)).toBe("Tab 5");
  });

  it("the chip names index and total; its text is `Tab N` on the dialog and the bare index on the sheet", () => {
    const pin = { index: 3, titleFragment: "Example" };
    expect(label(rows, null)).toBe("Browser tab: tab 2 of 2");
    expect(label(rows, pin)).toBe("Browser tab: tab 3 of 2");
    expect(text(rows, null, true)).toBe("Tab 2");
    expect(text(rows, null, false)).toBe("2");
    expect(text(rows, pin, true)).toBe("Tab 3");
  });

  // INFO: A reconnect can re-read fewer tabs while tabPin still holds the old index.
  it("ignores a pin whose index is no longer in the rows (reconnect shrinks the tab list)", () => {
    const stale = { index: 3, titleFragment: "Example" };
    expect(label(rows, stale)).toBe("Browser tab: tab 3 of 2");
    expect(model.tabChipRow(rows, stale)?.index).toBe(3);
    // INFO: Pin index 3 is absent, so the focused row, tab 2, is used.
    const smaller = [{ index: 2, titleFragment: "my/session/abc", focused: true }];
    expect(label(smaller, stale)).toBe("Browser tab: tab 2 of 1");
    expect(text(smaller, stale, true)).toBe("Tab 2");
    expect(text(smaller, stale, false)).toBe("2");
    // INFO: Pin index 3, now absent, falls back to the focused row rather than "tab 3 of 1".
    const shrunk = [{ index: 1, titleFragment: "Other", focused: true }];
    expect(label(shrunk, stale)).toBe("Browser tab: tab 1 of 1");
    expect(text(shrunk, stale, true)).toBe("Tab 1");
    expect(text(shrunk, stale, false)).toBe("1");
    // INFO: With no focused row either, the label is bare "Browser tab" / "Tab" / "".
    const unfocused = [{ index: 1, titleFragment: "Other", focused: false }];
    expect(label(unfocused, stale)).toBe("Browser tab");
    expect(text(unfocused, stale, true)).toBe("Tab");
    expect(text(unfocused, stale, false)).toBe("");
    expect(label([], stale)).toBe("Browser tab");
  });

  it("capturedTabIndex matches the capture URL to the focused tab's URL", () => {
    expect(model.capturedTabIndex(rows, "http://localhost:3000/a", "http://localhost:3000/a")).toBe(2);
    expect(model.capturedTabIndex(rows, "http://localhost:3000/a", "http://localhost:3000/b")).toBeNull();
    expect(model.capturedTabIndex(rows, undefined, "http://localhost:3000/a")).toBeNull();
  });

  it("T4 banner and announcements name the tabs", () => {
    expect(model.staleTabBanner(2, "my/session/abc", 3)).toBe("This capture is from tab 2 (my/session/abc). You're now on tab 3.");
    expect(model.staleTabBanner(null, null, null)).toBe("This capture is from the previous tab. You're now on another tab.");
    expect(model.tabsAnnouncement(3)).toBe("3 browser tabs.");
    expect(model.tabsAnnouncement(1)).toBe("1 browser tab.");
    expect(model.tabSelectedAnnouncement(rows[1]!)).toBe("Tab 3 selected: Example.");
  });

  it("T5/T6 error views carry the spec copy; T9 has its own; T7 unreachable inherits S8a", () => {
    expect(model.tabErrorView("tab-gone", "Tab 3 is gone or changed.")).toEqual({ title: "That tab is gone or changed. Pick a tab again.", detail: "" });
    expect(model.tabErrorView("no-page", "No page found")).toEqual({ title: "That tab is gone or changed. Pick a tab again.", detail: "No page found" });
    expect(model.tabErrorView("switch-failed", 'No tab found matching "x"')).toEqual({ title: "Couldn't switch tabs.", detail: 'No tab found matching "x"' });
    expect(model.tabErrorView("unreachable", "No browser connected")).toEqual({ title: "Can't reach the browser.", detail: "No browser connected" });
    // REASON: Permission denied has no wording of its own, because its real output has not been observed; it reuses the unreachable title.
    expect(model.tabErrorView("unreachable", "denied")).toEqual({ title: "Can't reach the browser.", detail: "denied" });
    // INFO: The picker shows one unreachable box; the tab alert yields to S8a by this shared title.
    expect(model.tabErrorView("unreachable", "x").title).toBe(model.BROWSER_UNREACHABLE_TITLE);
    expect(model.errorView("unreachable", "x").title).toBe(model.BROWSER_UNREACHABLE_TITLE);
  });

});
