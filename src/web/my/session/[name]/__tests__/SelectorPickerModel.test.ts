import { describe, expect, it, spyOn } from "bun:test";
// The namespace form is what makes the resolverAvailable() flip stubbable
// (a local import binding cannot be spied on).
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
  roleLabel,
  typeAhead,
  locationStrip,
  previewCrop,
  PREVIEW_BOX,
  PREVIEW_TEXT,
  type ListItem,
  CONTEXT_MAX_EDGE,
  contextLabel,
  contextPlan,
  advisoryBoxes,
  capMoreText,
  ADVISORY_BOX_CAP,
  type CaptureMeta as ContextCap,
  type CaptureData,
} from "../SelectorPickerModel";
import {
  AIM_OFFSET,
  HOLD_MS,
  TAP_SLOP,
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
  LIVE_COUNT_DEBOUNCE_MS,
  shellQuote,
  step,
  tagLabel,
  verdictOf,
  jpegCaption,
  zoomStep,
  ZOOM_FIT,
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STOPS,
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
      [0, 0, 0, 100, 100, -1, "div", "", "", 0, 0],
      [1, 0, 0, 0, 0, 0, "div", "", "", 0, 0], // display:contents wrapper
      [2, 10, 10, 20, 20, 1, "div", "", "", 0, 0],
      [3, 50, 50, 5, 5, 99, "div", "", "", 0, 0], // parent not in the dump
    ];
    expect(ancestry(n, 2).map((r) => r.i)).toEqual([0, 2]);
    expect(ancestry(n, 3).map((r) => r.i)).toEqual([3]);
  });
  it("zero-size rects never win the hit-test", () => {
    expect(hitTest([[0, 0, 0, 100, 100, -1, "div", "", "", 0, 0], [1, 10, 10, 0, 0, 0, "div", "", "", 0, 0]], 10, 10)!.i).toBe(0);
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
    expect(rectOf([3, 1, 2, 30, 40, 0, "button", "button", "Send", 0, 0])).toEqual({ i: 3, x: 1, y: 2, w: 30, h: 40, tag: "button" });
  });
  it("hit-test and ancestry keep the tag for the hover label", () => {
    const tagged: PickNode[] = [
      [0, 0, 0, 100, 100, -1, "html", "", "", 0, 0],
      [1, 10, 10, 50, 20, 0, "button", "", "", 0, 0],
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

// Add to message (no screenshot): header + Close-up line, notes in plain words.
const closeUp = (run: string, tail = "") => `${PICK_HEADER}\n- Close-up: for a picture of just this element, run: ${run}${tail}`;

describe("append strings", () => {
  const line = (selector: string, o: { matchCount?: number; unreachable?: boolean; addAnyway?: boolean } = {}) =>
    pickMessage(selector, appendNote({ selector, ...o }));
  it("CSS, 1 match", () => expect(line('[data-testid="send"]', { matchCount: 1 })).toBe(closeUp(`use-code-cli see '[data-testid="send"]'`)));
  it("CSS, N>1 (P6) with pick-time N", () => expect(line("nav a", { matchCount: 3 })).toBe(closeUp("use-code-cli see 'nav a'", " (matches 3 elements; first is used)")));
  it("CSS, 0 + Add anyway (P1+P7)", () => expect(line("#send-btn", { matchCount: 0, addAnyway: true })).toBe(closeUp("use-code-cli see '#send-btn'", " (no match when added)")));
  it("@ref", () => expect(line("@e12")).toBe(closeUp("use-code-cli see '@e12'", " (content only, no size check)")));
  it("@ref keeps its own note even when unreachable", () => expect(line("@e12", { unreachable: true })).toBe(closeUp("use-code-cli see '@e12'", " (content only, no size check)")));
  it("typed CSS, browser unreachable (P2+P7)", () =>
    expect(line('[data-testid="send"]', { unreachable: true })).toBe(closeUp(`use-code-cli see '[data-testid="send"]'`, " (not checked, browser unreachable)")));
  it("no backticks and no leading ! anywhere in the block", () => {
    const text = pickMessage("#x", { kind: "multi", count: 2 }, { pageUrl: "https://example.com/a", tab: 2 }, "/u/c.jpg");
    expect(text).not.toContain("`");
    for (const l of text.split("\n")) expect(l.startsWith("!")).toBe(false);
    expect(text).not.toContain("!use-code-cli");
  });
  it("runLine is the runnable command: no ! marker, no backticks", () => {
    expect(runLine("#a")).toBe("use-code-cli see '#a'");
    expect(runLine("  #a  ")).toBe("use-code-cli see '#a'");
    const note = appendNote({ selector: "#x", matchCount: 3 });
    const ctx = { pageUrl: "https://example.com/app", pageRequest: { method: "GET", target: "https://example.com/app" } };
    expect(runLine("#x", note, ctx)).toBe(
      "use-code-cli see '#x'  # matches 3 elements; first is used · at https://example.com/app · GET https://example.com/app",
    );
  });
  it("quotes single quotes POSIX-style, like see", () => {
    expect(shellQuote("a[title='x']")).toBe(`'a[title='\\''x'\\'']'`);
    expect(pickMessage("  #a  ")).toBe(closeUp("use-code-cli see '#a'"));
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
  it("§3f.9.5/§3f.9.7: with the resolver FLIPPED, a >>> path measures, appends plainly and live-counts", () => {
    // resolverAvailable() is read through the module namespace, so the flip can be
    // simulated without changing the constant: this is the contract for A day.
    const flip = spyOn(model, "resolverAvailable").mockReturnValue(true);
    try {
      expect(kindBadgeLabel("#host >>> #inner")).toEqual({ icon: "measurable", text: "Measurable · CSS" });
      expect(contentOnlyNotice("#host >>> #inner")).toBeNull();
      expect(pickedAnnouncement("#host >>> #inner", 1)).toBe("Picked #host >>> #inner, measurable, 1 match.");
      expect(pickMessage("#host >>> #inner", appendNote({ selector: "#host >>> #inner", matchCount: 1 }))).toBe(closeUp("use-code-cli see '#host >>> #inner'"));
      expect(appendNote({ selector: "#host >>> #inner", matchCount: 1 })).toEqual({ kind: "none" });
      expect(appendNote({ selector: "#host >>> #inner", matchCount: 3 })).toEqual({ kind: "multi", count: 3 });
      const ok = { selector: "#host >>> #inner", fromPick: false, browserDown: false, captureReady: true };
      expect(liveCountEligible(ok)).toBe(true);
      // Unflipped (the real state today) the same input is content-only.
      flip.mockReturnValue(false);
      expect(liveCountEligible(ok)).toBe(false);
    } finally {
      flip.mockRestore();
    }
    // The real flag is now true (flipped §3f.9.9), so the restored state is the flipped one.
    expect(resolverAvailable()).toBe(true);
  });

  it("§3f: a >>> path is its own kind, measurable now the resolver is available", () => {
    expect(classify("#host >>> #inner")).toBe("shadow");
    expect(classify(" #host >>> a ")).toBe("shadow");
    // Flipped (§3f.9.9): the upstream resolver landed, so a >>> path measures.
    expect(resolverAvailable()).toBe(true);
    expect(kindBadgeLabel("#host >>> #inner")).toEqual({ icon: "measurable", text: "Measurable · CSS" });
    expect(kindBadgeLabel("#send")).toEqual({ icon: "measurable", text: "Measurable · CSS" });
    expect(contentOnlyNotice("#host >>> #inner")).toBeNull();
    expect(contentOnlyNotice("@e12")).toContain("@ref captures carry no rect");
    expect(contentOnlyNotice("#send")).toBeNull();
    expect(pickedAnnouncement("#host >>> #inner", 1)).toBe("Picked #host >>> #inner, measurable, 1 match.");
    expect(pickMessage("#host >>> #inner", appendNote({ selector: "#host >>> #inner" }))).toBe(
      closeUp("use-code-cli see '#host >>> #inner'"),
    );
  });

  it("§3f: without a resolver the >>> path still degrades honestly to content-only", () => {
    // The capability branch itself is unchanged: force the old world and the
    // content-only copy returns (this is what a future probe would fall back to).
    const flip = spyOn(model, "resolverAvailable").mockReturnValue(false);
    try {
      expect(kindBadgeLabel("#host >>> #inner")).toEqual({ icon: "content", text: "Content only · shadow" });
      expect(contentOnlyNotice("#host >>> #inner")).toContain("no size check");
      expect(pickedAnnouncement("#host >>> #inner", 1)).toBe("Picked #host >>> #inner, content only.");
      expect(pickMessage("#host >>> #inner", appendNote({ selector: "#host >>> #inner" }))).toBe(
        closeUp("use-code-cli see '#host >>> #inner'", " (content only, no size check, shadow DOM)"),
      );
    } finally {
      flip.mockRestore();
    }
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
    expect(jpegCaption(base as any)).toBeNull();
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
    // S10: a timeout is its own state, not "Can't reach the browser."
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
  it("zoomAt clamps zoom to [ZOOM_MIN, ZOOM_MAX] and scroll at 0", () => {
    const v: PreviewView = { fit: 0.4, zoom: 2, scrollX: 10, scrollY: 0 };
    expect(zoomAt(v, 50, 0, 0).zoom).toBe(ZOOM_MAX);
    expect(zoomAt(v, 0.01, 400, 300)).toEqual({ fit: 0.4, zoom: ZOOM_MIN, scrollX: 0, scrollY: 0 });
    expect(clampZoom(NaN)).toBe(ZOOM_FIT);
  });
  it("zooms out below fit-to-width, down to a quarter", () => {
    expect(ZOOM_MIN).toBeLessThan(ZOOM_FIT);
    expect(clampZoom(0.5)).toBe(0.5);
    expect(clampZoom(0.1)).toBe(ZOOM_MIN);
  });
  it("zoomStep walks round stops both ways and stays inside the range", () => {
    expect(ZOOM_STOPS.map((z) => Math.round(z * 100))).toEqual([25, 33, 50, 67, 75, 100, 125, 150, 200, 300, 400, 600, 800]);
    expect(ZOOM_STOPS).toContain(ZOOM_FIT);
    const walk = (from: number, dir: 1 | -1, n: number) => {
      const seen: number[] = [];
      let z = from;
      for (let i = 0; i < n; i++) {
        z = zoomStep(z, dir);
        seen.push(Math.round(z * 100));
      }
      return seen;
    };
    expect(walk(ZOOM_FIT, -1, 6)).toEqual([75, 67, 50, 33, 25, 25]); // floor holds
    expect(walk(ZOOM_FIT, 1, 8)).toEqual([125, 150, 200, 300, 400, 600, 800, 800]); // ceiling holds
    expect(zoomStep(zoomStep(ZOOM_FIT, 1), -1)).toBe(ZOOM_FIT); // + then − is reversible
  });
  it("zoomStep moves off a continuous wheel/pinch zoom to the stop beyond it", () => {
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
    expect(inViewAtCapture([0, 0, 900, 10, 101, -1, "div", "", "", 0, 0], cap)).toBe(true); // straddles the top edge
    expect(inViewAtCapture([0, 0, 900, 10, 100, -1, "div", "", "", 0, 0], cap)).toBe(false); // ends exactly at it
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
  it("§3j matchesQuery: normalised, multi-term AND in any order, substring not prefix, tag, group row, empty", () => {
    const terms = (q: string) => queryTerms(q);
    // Case and whitespace are normalised on both sides.
    expect(matchesQuery(L[7]!, terms("  SENd   "))).toBe(true);
    expect(queryTerms("  Send   BTN ")).toEqual(["send", "btn"]);
    expect(queryTerms("   ")).toEqual([]);
    // Multi-term AND in any order, each a substring anywhere.
    const btn = [100, 0, 0, 10, 10, -1, "button", "button", "Send message", 0, 0] as PickNode;
    expect(matchesQuery(btn, terms("message send"))).toBe(true);
    expect(matchesQuery(btn, terms("send zzz"))).toBe(false);
    // Substring, not prefix: "end" matches inside "Send".
    expect(matchesQuery(btn, terms("end"))).toBe(true);
    // Tag matches.
    expect(matchesQuery(btn, terms("button"))).toBe(true);
    expect(matchesQuery(btn, terms("a"))).toBe(true);
    // A group row matches on its own name (heading 2, Chat).
    expect(matchesQuery(L[4]!, terms("heading"))).toBe(true);
    expect(matchesQuery(L[4]!, terms("chat"))).toBe(true);
    // The selector and the id are not searched: node[6] is the tag, nothing else.
    expect(matchesQuery([100, 0, 0, 10, 10, -1, "div", "div", "", 0, 0] as PickNode, terms("#app"))).toBe(false);
    // Empty query matches everything.
    expect(matchesQuery(btn, [])).toBe(true);
  });
  it("§3j buildList: filter after interesting, before the split; total post-filter; cap after; headers only with survivors", () => {
    // "Send" survives in view; "Privacy" is in rest. Both are interesting.
    const m = buildList(L, full, false, 2000, "send");
    expect(m.options.map((o) => o.i)).toEqual([7]);
    expect(m.total).toBe(1);
    expect(m.items.filter((it) => it.kind === "section").map((it) => (it as { section: string }).section)).toEqual(["view"]);
    // A rest match still lands in Rest of the page.
    const r = buildList(L, full, false, 2000, "privacy");
    expect(r.items.map((it) => (it.kind === "section" ? it.section : it.i))).toEqual(["rest", 9]);
    expect(r.total).toBe(1);
    // The empty query is the current behaviour, byte-identical.
    expect(buildList(L, full, false, 7, "")).toEqual(buildList(L, full, false, 7));
    // Cap counts after the filter.
    const capped = buildList(L, cap, true, 1, "div");
    expect([capped.total, capped.options.length, capped.capped]).toEqual([2, 1, true]);
    // The interesting filter runs first: with showAll=false, the plain "div" (5) is not searched.
    expect(buildList(L, cap, false, 2000, "plain").options).toEqual([]);
  });
  it("§3j buildList: a group row survives alone; a header with no surviving options is dropped", () => {
    const g = [3, 0, 1060, 1280, 640, 0, "main", "main", "", 0, 0] as PickNode;
    const withGroup: PickNode[] = [g, [10, 0, 1070, 10, 10, 3, "a", "link", "Orphan", 0, 0] as PickNode];
    const m = buildList(withGroup, full, false, 2000, "main");
    expect(m.options.map((o) => o.i)).toEqual([3]);
    expect(m.options[0]!.group).toBe(true);
    expect(m.items.filter((it) => it.kind === "section")).toHaveLength(1);
    // No survivor in a section: no header for it.
    const none = buildList(L, full, false, 2000, "privacy");
    expect(none.items.filter((it) => it.kind === "section").map((it) => (it as { section: string }).section)).toEqual(["rest"]);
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
  it("shadow-host caption (OQ-9 stage 1): only when the API flagged an open shadow host", () => {
    expect(shadowHostCaption({ shadowHost: true })).toBe(SHADOW_HOST_CAPTION);
    expect(shadowHostCaption({})).toBeNull();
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

});

describe("advisory boxes over the still (OQ-25 §3a.2 D1)", () => {
  // The fixture capture: dpr 2, scrolled to y=1200, viewport 1280×800 => image 2560×1600.
  const cap: ContextCap = { mode: "page", dpr: 2, scroll: { x: 0, y: 1200 }, viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2000 } };
  const img = { w: 2560, h: 1600 };
  const scale = 0.5; // the test DOM shows the image at half its pixel size
  const boxes = (rects: Array<{ x: number; y: number; w: number; h: number }> | null, over: Partial<Parameters<typeof advisoryBoxes>[0]> = {}) =>
    advisoryBoxes({ rects, capture: cap, scale, image: img, picked: false, hover: false, ...over });

  it("N=1 draws exactly that one box, in display px (rect − scroll)·dpr·scale", () => {
    // doc (1060,1852) -> image (2120,1304) -> display (1060,652) at scale 0.5
    expect(boxes([{ x: 1060, y: 1852, w: 164, h: 32 }])).toEqual([{ left: 1060, top: 652, width: 164, height: 32 }]);
  });

  it("N>1 draws one box per match, all exactly equal in treatment (no rank, no differentiation)", () => {
    const list = [
      { x: 0, y: 1200, w: 100, h: 40 },
      { x: 0, y: 1250, w: 100, h: 40 },
      { x: 0, y: 1300, w: 100, h: 40 },
    ];
    const out = boxes(list);
    expect(out).toHaveLength(3);
    // Each box is the plain geometry; nothing about it encodes an index.
    expect(out).toEqual(list.map((r) => ({ left: r.x * 2 * scale, top: (r.y - 1200) * 2 * scale, width: r.w * 2 * scale, height: r.h * 2 * scale })));
  });

  it("a rect entirely off the image draws no box for it; the others still draw", () => {
    const onImage = { x: 0, y: 1200, w: 100, h: 40 };
    const above = { x: 0, y: 100, w: 100, h: 40 }; // above the captured viewport
    const below = { x: 0, y: 5000, w: 100, h: 40 }; // beyond the document
    expect(boxes([above, onImage, below])).toEqual([{ left: 0, top: 0, width: 100, height: 40 }]);
  });

  it("no box at all when NO match is on-image, even though the count shows", () => {
    expect(boxes([{ x: 0, y: 10, w: 100, h: 40 }, { x: 0, y: 9000, w: 100, h: 40 }])).toEqual([]);
  });

  it("a partially visible rect is clipped at the image edge, not dropped", () => {
    // Straddles the capture's left edge (scroll.x = 0) and the bottom edge.
    const out = boxes([{ x: -50, y: 1900, w: 100, h: 200 }]);
    // x clipped to 0..(50)·dpr; bottom clipped at image h=1600 => doc y 2000.
    expect(out).toEqual([{ left: 0, top: (1900 - 1200) * 2 * scale, width: 50 * 2 * scale, height: (2000 - 1900) * 2 * scale }]);
  });

  it("guards: nothing while picked, hovering, no capture, no scale or fresh (empty rects)", () => {
    const one = [{ x: 0, y: 1200, w: 100, h: 40 }];
    expect(boxes(one, { picked: true })).toEqual([]);
    expect(boxes(one, { hover: true })).toEqual([]);
    expect(boxes(one, { capture: null })).toEqual([]);
    expect(boxes(one, { scale: 0 })).toEqual([]);
    expect(boxes(null)).toEqual([]);
    expect(boxes([])).toEqual([]);
    // No image measured yet: nothing can be placed.
    expect(boxes(one, { image: { w: 0, h: 0 } })).toEqual([]);
  });

  it("a threshold-free group: one empty rect among many adds no box, the rest survive", () => {
    expect(boxes([{ x: 0, y: 1200, w: 0, h: 0 }, { x: 0, y: 1200, w: 100, h: 40 }])).toHaveLength(1);
  });

  it("+N more is cap-driven only: the count above the cap names what was dropped, never off-image", () => {
    expect(capMoreText(57, 50)).toBe("+7 more");
    expect(capMoreText(57)).toBe("+7 more"); // default cap is the model's ADVISORY_BOX_CAP
    expect(capMoreText(50, 50)).toBe("");
    expect(capMoreText(3, 50)).toBe("");
    // Off-image matches add no text: that is advisoryBoxes' business, not the note's.
    expect(capMoreText(1, 50)).toBe("");
  });
});

describe("OQ-26 page context: sanitize + segment + pickMessage assembly", () => {
  it("sanitizePageUrl keeps query, strips userinfo + credentials, preserves path", () => {
    expect(sanitizePageUrl("https://alice:secret@example.com:8443/orders/42?tab=items&sort=asc#frag")).toBe(
      "https://example.com:8443/orders/42?tab=items&sort=asc#frag",
    );
  });

  it("sanitizePageUrl collapses whitespace and strips control chars/backticks", () => {
    const out = sanitizePageUrl("  https://example.com/a`b \n c  ");
    expect(out).not.toContain("`");
    expect(out).not.toMatch(/[\u0000-\u001f]/);
    // whitespace collapsed (no double spaces) and the URL is still a valid absolute URL
    expect(out).not.toContain("  ");
    expect(out.startsWith("https://example.com/")).toBe(true);
    expect(new URL(out).hostname).toBe("example.com");
  });

  it("sanitizePageUrl returns empty for empty/undefined", () => {
    expect(sanitizePageUrl(undefined)).toBe("");
    expect(sanitizePageUrl(null)).toBe("");
    expect(sanitizePageUrl("   ")).toBe("");
  });

  it("sanitizeContextText collapses whitespace and neutralizes backticks/control chars", () => {
    expect(sanitizeContextText("POST  /a`b\n\t c\u0007")).toBe("POST /a b c");
  });

  it("formatPageRequest: form-like method + target", () => {
    expect(formatPageRequest({ method: "POST", target: "https://example.com/checkout?x=1" })).toBe(
      "POST https://example.com/checkout?x=1",
    );
  });

  it("formatPageRequest: defaults method-less anchor to GET when caller supplies GET", () => {
    expect(formatPageRequest({ method: "GET", target: "/docs/page" })).toBe("GET /docs/page");
  });

  it("formatPageRequest: unknown/absent request yields empty string (never guessed)", () => {
    expect(formatPageRequest(null)).toBe("");
    expect(formatPageRequest(undefined)).toBe("");
    expect(formatPageRequest({})).toBe("");
  });

  it("formatPageRequest: method present but target missing is explicit, not guessed", () => {
    expect(formatPageRequest({ method: "POST" })).toBe("POST (target unknown)");
  });

  it("pageContextSegment: url + method+target joined honestly", () => {
    expect(pageContextSegment({ pageUrl: "https://example.com/cart?x=1", pageRequest: { method: "POST", target: "https://example.com/checkout?x=1" } }))
      .toBe("at https://example.com/cart?x=1 · POST https://example.com/checkout?x=1");
  });

  it("pageContextSegment: url only when request unknown (no method guess)", () => {
    expect(pageContextSegment({ pageUrl: "https://example.com/cart?x=1", pageRequest: null }))
      .toBe("at https://example.com/cart?x=1");
  });

  it("pageContextSegment: no capture url => no segment", () => {
    expect(pageContextSegment({ pageUrl: undefined, pageRequest: { method: "GET", target: "/" } })).toBe("");
    expect(pageContextSegment({})).toBe("");
  });

  const SHOT_CLOSE = "- Close-up: the screenshot is the whole page. For a close-up of just this element, run: ";

  it("CSS pick with screenshot + URL + tab is exactly the approved 4-line block", () => {
    const sel = "#root > div > div > div:nth-of-type(5)";
    expect(pickMessage(sel, { kind: "none" }, { pageUrl: "http://localhost:3000/my/project/%2FVolumes", tab: 2 }, "/tmp/u/ctx-1.jpg")).toBe(
      [
        "Picked element (from the selector picker):",
        "- Screenshot: [image: /tmp/u/ctx-1.jpg]",
        `${SHOT_CLOSE}use-code-cli see --tab 2 '${sel}'`,
        "- Page: http://localhost:3000/my/project/%2FVolumes (browser tab 2)",
      ].join("\n"),
    );
  });

  it("no screenshot => no Screenshot line, and the Close-up line does not mention one", () => {
    expect(pickMessage("#btn", { kind: "none" }, { pageUrl: "https://example.com/a", tab: 2 }, null)).toBe(
      [PICK_HEADER, "- Close-up: for a picture of just this element, run: use-code-cli see --tab 2 '#btn'", "- Page: https://example.com/a (browser tab 2)"].join("\n"),
    );
  });

  it("no URL => no Page line (never invented); the tab still rides in --tab", () => {
    for (const pageUrl of [undefined, null, "", "   "]) {
      expect(pickMessage("#btn", { kind: "none" }, { pageUrl, tab: 2 }, "/u/c.jpg")).toBe(
        [PICK_HEADER, "- Screenshot: [image: /u/c.jpg]", `${SHOT_CLOSE}use-code-cli see --tab 2 '#btn'`].join("\n"),
      );
    }
  });

  it("no known tab => no --tab and no (browser tab N) (never guessed)", () => {
    for (const tab of [undefined, null]) {
      expect(pickMessage("#btn", { kind: "none" }, { pageUrl: "https://example.com/a", tab }, "/u/c.jpg")).toBe(
        [PICK_HEADER, "- Screenshot: [image: /u/c.jpg]", `${SHOT_CLOSE}use-code-cli see '#btn'`, "- Page: https://example.com/a"].join("\n"),
      );
    }
    expect(pickMessage("#btn")).toBe(closeUp("use-code-cli see '#btn'"));
  });

  it("every note renders in plain words at the end of the Close-up line", () => {
    const close = (note: Parameters<typeof pickMessage>[1]) =>
      pickMessage("#x", note, { pageUrl: "https://example.com/a", tab: 1 }, "/u/c.jpg").split("\n")[2];
    expect(close({ kind: "multi", count: 3 })).toBe(`${SHOT_CLOSE}use-code-cli see --tab 1 '#x' (matches 3 elements; first is used)`);
    expect(close({ kind: "unreachable" })).toBe(`${SHOT_CLOSE}use-code-cli see --tab 1 '#x' (not checked, browser unreachable)`);
    expect(close({ kind: "no-match" })).toBe(`${SHOT_CLOSE}use-code-cli see --tab 1 '#x' (no match when added)`);
    expect(close({ kind: "ref" })).toBe(`${SHOT_CLOSE}use-code-cli see --tab 1 '#x' (content only, no size check)`);
    expect(close({ kind: "shadow" })).toBe(`${SHOT_CLOSE}use-code-cli see --tab 1 '#x' (content only, no size check, shadow DOM)`);
  });

  it("the Page line is the last line: the slot task 3b's Source line follows", () => {
    const lines = pickMessage("#x", { kind: "none" }, { pageUrl: "https://example.com/a", tab: 1 }, "/u/c.jpg").split("\n");
    expect(lines[lines.length - 1]).toBe("- Page: https://example.com/a (browser tab 1)");
  });

  it("task 3b: the Source line follows the Page line when the server sent a folder", () => {
    const src = "/Volumes/GoldenSnake/git/use-code-cli/src/web/my/project/[name]/";
    expect(pickMessage("#x", { kind: "none" }, { pageUrl: "http://localhost:3000/my/project/%2FVolumes", tab: 2, source: src }, "/u/c.jpg")).toBe(
      [
        PICK_HEADER,
        "- Screenshot: [image: /u/c.jpg]",
        `${SHOT_CLOSE}use-code-cli see --tab 2 '#x'`,
        "- Page: http://localhost:3000/my/project/%2FVolumes (browser tab 2)",
        `- Source: ${src}`,
      ].join("\n"),
    );
  });

  it("task 3b: no folder => no Source line; no Page line => no Source line either", () => {
    for (const source of [undefined, null, "", "   "]) {
      expect(pickMessage("#x", { kind: "none" }, { pageUrl: "https://example.com/a", source }, null)).not.toContain("- Source:");
    }
    expect(pickMessage("#x", { kind: "none" }, { pageUrl: "", source: "/repo/src/web/my/projects/" }, null)).not.toContain("- Source:");
    expect(sourceLine("/repo/src/web/my/projects/")).toBe("- Source: /repo/src/web/my/projects/");
    expect(sourceLine("/a`b\nc/")).toBe("- Source: /a b c/");
  });

  it("task 3b: page/full captures with a Page line get the Source line; element captures do not", () => {
    expect(markerLine("[image: /u/p.png]", { mode: "full", pageUrl: "http://localhost:3000/my/tunnel", source: "/repo/src/web/my/tunnel/" })).toBe(
      "Full-page capture (from the selector picker):\n- Screenshot: [image: /u/p.png]\n- Page: http://localhost:3000/my/tunnel\n- Source: /repo/src/web/my/tunnel/",
    );
    expect(markerLine("[image: /u/p.png]", { mode: "page", pageUrl: "", source: "/repo/src/web/my/tunnel/" })).not.toContain("- Source:");
    expect(markerLine("[image: /u/el.png]", { mode: "element", source: "/repo/src/web/my/tunnel/" })).not.toContain("- Source:");
  });

  it("task 3b: Copy command never carries the source", () => {
    expect(runLine("#x", { kind: "none" }, { pageUrl: "http://localhost:3000/my/tunnel", tab: 2, source: "/repo/src/web/my/tunnel/" }))
      .toBe("use-code-cli see --tab 2 '#x'  # at http://localhost:3000/my/tunnel");
  });

  it("pageLine carries the element's request when it yielded one, never a guessed one", () => {
    expect(pageLine({ pageUrl: "https://example.com/form", pageRequest: { method: "POST", target: "https://example.com/submit" }, tab: 2 }))
      .toBe("- Page: https://example.com/form (browser tab 2), request: POST https://example.com/submit");
    expect(pageLine({ pageUrl: "https://example.com/x", pageRequest: null })).toBe("- Page: https://example.com/x");
    expect(pageLine({ pageUrl: "" })).toBe("");
  });

  it("the selector keeps its shell quoting in the run command", () => {
    expect(pickMessage("[data-testid='send']")).toBe(closeUp("use-code-cli see '[data-testid='\\''send'\\'']'"));
  });

  it("Copy command (runLine) is unchanged: plain shell command with the # comment", () => {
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
  });

  it("pickMessage sanitizes backticks/control chars in context (no injection, no stray lines)", () => {
    const text = pickMessage("#x", { kind: "none" }, { pageUrl: "https://ex.com/a`b", pageRequest: { method: "GE`T", target: "/t`ar\nget" } });
    expect(text).not.toContain("`");
    expect(text).not.toMatch(/[\r\t\u0000]/);
    // Exactly the header, Close-up and Page lines: the newline in the target did not add one.
    expect(text.split("\n")).toHaveLength(3);
    expect(text).toContain(", request: GE T /t ar get");
    expect(text).toMatch(/- Page: https:\/\/ex\.com\/a(%20| )?b/);
  });

  it("markerLine: a page capture is labeled and carries the Page line", () => {
    expect(markerLine("[image: /u/see-1.png]", { mode: "page", pageUrl: "https://example.com/app?tab=1" }))
      .toBe("Page capture (from the selector picker):\n- Screenshot: [image: /u/see-1.png]\n- Page: https://example.com/app?tab=1");
  });

  it("markerLine: a full capture behaves the same", () => {
    expect(markerLine("[image: /u/full.png]", { mode: "full", pageUrl: "https://example.com/docs#x" }))
      .toBe("Full-page capture (from the selector picker):\n- Screenshot: [image: /u/full.png]\n- Page: https://example.com/docs#x");
  });

  // TASK 1: a desktop capture is a mode of its own (not "file"), so captions and
  // the edited line can say where the image came from.
  it("markerLine: a desktop capture is its own mode, labeled like an image with no Page line", () => {
    const mode: CaptureData["mode"] = "desktop";
    expect(markerLine("[image: /u/desk.png]", { mode }))
      .toBe("Desktop capture (from the selector picker):\n- Image: [image: /u/desk.png]");
  });

  it("markerLine: no URL => no Page line (never invented); no input => marker alone", () => {
    expect(markerLine("[image: /u/p.png]")).toBe("[image: /u/p.png]");
    expect(markerLine("[image: /u/p.png]", null)).toBe("[image: /u/p.png]");
    expect(markerLine("[image: /u/p.png]", { mode: "page", pageUrl: "" })).toBe("Page capture (from the selector picker):\n- Screenshot: [image: /u/p.png]");
    expect(markerLine("[image: /u/p.png]", { mode: "page", pageUrl: "   " })).toBe("Page capture (from the selector picker):\n- Screenshot: [image: /u/p.png]");
  });

  it("markerLine: an element capture adds a labeled see --file line (no Page line: the image is not the page)", () => {
    expect(markerLine("[image: /u/el.png]", { mode: "element", pageUrl: "https://example.com/app" })).toBe(
      "Element capture (from the selector picker):\n- Screenshot: [image: /u/el.png]\n- Reading the image: if you cannot see images, run: use-code-cli see --file '/u/el.png'",
    );
  });

  it("markerLine: a marker that is not [image: path] gets no see --file line", () => {
    expect(markerLine("not a marker", { mode: "element" })).toBe("Element capture (from the selector picker):\n- Screenshot: not a marker");
  });

  it("markerLine applies sanitizePageUrl: credentials stripped", () => {
    const raw = "https://alice:secret@example.com:8443/orders/42?tab=items#frag";
    const text = markerLine("[image: /u/p.png]", { mode: "page", pageUrl: raw });
    expect(text.split("\n")[2]).toBe(`- Page: ${sanitizePageUrl(raw)}`);
    expect(text).not.toContain("secret");
    expect(text).not.toContain("alice");
  });

  it("page context never touches the [image: path] marker", () => {
    const text = pickMessage("#x", { kind: "none" }, { pageUrl: "https://example.com", pageRequest: { method: "GET", target: "https://example.com" } }, "/u/see-1.png");
    expect(text.split("\n")[1]).toBe("- Screenshot: [image: /u/see-1.png]");
    expect(text).toContain("- Page: https://example.com/, request: GET https://example.com");
  });
});

describe("railOverflow (§3g mobile rail, §4a)", () => {
  const o = model.railOverflow;

  it("says none while the rail fits, whatever the scroll position claims", () => {
    expect(o(260, 260, 0)).toBe("none");
    expect(o(260, 261, 0)).toBe("none");
    // 1px tolerance for fractional layout widths.
    expect(o(261, 260, 0)).toBe("none");
    // Before layout there is nothing to fade.
    expect(o(0, 0, 0)).toBe("none");
  });

  it("names the side that still hides content: end at the start, start at the end", () => {
    // The spec's measurement: 965px of rail in a 260px window.
    expect(o(965, 260, 0)).toBe("end");
    expect(o(965, 260, 1)).toBe("end");
    expect(o(965, 260, 200)).toBe("both");
    expect(o(965, 260, 705)).toBe("start");
    // Over-scroll (rubber band) still reads as the end.
    expect(o(965, 260, 720)).toBe("start");
  });
});

describe("browser tab selector copy (§3h)", () => {
  const rows = [
    { index: 2, titleFragment: "my/session/abc", focused: true },
    { index: 3, titleFragment: "Example", focused: false },
  ];

  it("the chip always states index and total in its accessible name", () => {
    expect(model.tabChipLabel(rows, null)).toBe("Browser tab: tab 2 of 2");
    expect(model.tabChipLabel(rows, { index: 3, titleFragment: "Example" })).toBe("Browser tab: tab 3 of 2");
    expect(model.tabChipLabel([], null)).toBe("Browser tab");
  });

  it("the visible chip is `Tab N` on the dialog and the bare index on the sheet", () => {
    expect(model.tabChipText(rows, null, true)).toBe("Tab 2");
    expect(model.tabChipText(rows, null, false)).toBe("2");
    expect(model.tabChipText(rows, { index: 3, titleFragment: "Example" }, true)).toBe("Tab 3");
  });

  // T26: a reconnect can re-read fewer tabs while tabPin still holds the old index.
  it("ignores a pin whose index is no longer in the rows (reconnect shrinks the tab list)", () => {
    const stale = { index: 3, titleFragment: "Example" };
    expect(model.tabChipLabel(rows, stale)).toBe("Browser tab: tab 3 of 2");
    expect(model.tabChipRow(rows, stale)?.index).toBe(3);
    // Pin 2 survives a shrink to one row, even though the total changed.
    const smaller = [{ index: 2, titleFragment: "my/session/abc", focused: true }];
    expect(model.tabChipLabel(smaller, stale)).toBe("Browser tab: tab 2 of 1");
    expect(model.tabChipText(smaller, stale, true)).toBe("Tab 2");
    expect(model.tabChipText(smaller, stale, false)).toBe("2");
    // Pin index 3 (now absent) falls back to the focused row rather than "tab 3 of 1".
    const shrunk = [{ index: 1, titleFragment: "Other", focused: true }];
    expect(model.tabChipLabel(shrunk, stale)).toBe("Browser tab: tab 1 of 1");
    expect(model.tabChipText(shrunk, stale, true)).toBe("Tab 1");
    expect(model.tabChipText(shrunk, stale, false)).toBe("1");
    // No focused row either: bare "Browser tab" / "Tab" / "".
    const unfocused = [{ index: 1, titleFragment: "Other", focused: false }];
    expect(model.tabChipLabel(unfocused, stale)).toBe("Browser tab");
    expect(model.tabChipText(unfocused, stale, true)).toBe("Tab");
    expect(model.tabChipText(unfocused, stale, false)).toBe("");
    expect(model.tabChipLabel([], stale)).toBe("Browser tab");
  });

  it("capturedTabIndex matches the capture URL to the focused tab's URL", () => {
    expect(model.capturedTabIndex(rows, "http://localhost:3000/a", "http://localhost:3000/a")).toBe(2);
    expect(model.capturedTabIndex(rows, "http://localhost:3000/a", "http://localhost:3000/b")).toBeNull();
    expect(model.capturedTabIndex(rows, undefined, "http://localhost:3000/a")).toBeNull();
  });

  it("T4 banner names the capture's tab and the current one", () => {
    expect(model.staleTabBanner(2, "my/session/abc", 3)).toBe("This capture is from tab 2 (my/session/abc). You're now on tab 3.");
    expect(model.staleTabBanner(null, null, null)).toBe("This capture is from the previous tab. You're now on another tab.");
  });

  it("T5/T6 error views carry the spec copy; T9 has its own; T7 unreachable inherits S8a", () => {
    expect(model.tabErrorView("tab-gone", "Tab 3 is gone or changed.")).toEqual({ title: "That tab is gone or changed. Pick a tab again.", detail: "" });
    expect(model.tabErrorView("no-page", "No page found")).toEqual({ title: "That tab is gone or changed. Pick a tab again.", detail: "No page found" });
    expect(model.tabErrorView("switch-failed", 'No tab found matching "x"')).toEqual({ title: "Couldn't switch tabs.", detail: 'No tab found matching "x"' });
    expect(model.tabErrorView("unreachable", "No browser connected")).toEqual({ title: "Can't reach the browser.", detail: "No browser connected" });
    // T8 (permission denied) has no invented copy: it reuses T7's until real output is observed (OQ-T2).
    expect(model.tabErrorView("unreachable", "denied")).toEqual({ title: "Can't reach the browser.", detail: "denied" });
    // The picker shows one unreachable box: the tab alert yields to S8a by this shared title.
    expect(model.tabErrorView("unreachable", "x").title).toBe(model.BROWSER_UNREACHABLE_TITLE);
    expect(model.errorView("unreachable", "x").title).toBe(model.BROWSER_UNREACHABLE_TITLE);
  });

  it("announcements: open count and selection", () => {
    expect(model.tabsAnnouncement(3)).toBe("3 browser tabs.");
    expect(model.tabsAnnouncement(1)).toBe("1 browser tab.");
    expect(model.tabSelectedAnnouncement(rows[1]!)).toBe("Tab 3 selected: Example.");
  });
});
