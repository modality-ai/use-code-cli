import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import SelectorPicker from "../SelectorPicker.client";
import { ADVISORY_BOX_CAP } from "../../../../../lib/see-pick";
import ChatInput from "../ChatInput.client";
import { named } from "../../../../../lib/__tests__/named-cases";
import { nodes, pickBlock, selectors } from "./selector-picker-fixture";
import { contextImageApi } from "../context-image";

type Reply = Record<string, unknown>;
let calls: { url: string; body: any; signal?: AbortSignal | null }[] = [];
let routes: Record<string, (body: any) => Reply> = {};
let originalFetch: typeof fetch;
let originalMatchMedia: unknown;
let originalClipboard: PropertyDescriptor | undefined;
const originalContextApi = { ...contextImageApi };
const ATTACH_KEY = "use-code-cli:selector-picker:attach-context";
const EDIT_KEY = "use-code-cli:selector-picker:edit";

const win = () => (globalThis as any).window ?? globalThis;
const idx = (selector: string) => selectors.indexOf(selector);

const pickCapture = (scrollAfter = { x: 0, y: 1200 }): Reply => ({
  success: true,
  data: {
    capture: {
      path: "/u/see-1.png",
      url: "/my/api/upload-list/see-1.png",
      marker: "[image: /u/see-1.png]",
      mode: "page",
      dpr: 2,
      scroll: { x: 0, y: 1200 },
      viewport: { w: 1280, h: 800 },
      doc: { w: 1280, h: 2000 },
      capturedAt: "2026-12-10T12:04:31.000Z",
    },
    nodes,
    scrollAfter,
  },
});

/** A /pick reply for node i (rect from the dump, so no DOM-change V4). */
const pickReply = (i: number, extra: Reply = {}): Reply => {
  const [, x, y, w, h] = nodes[i]!;
  return { success: true, data: { i, selector: selectors[i], kind: "testid", matchCount: 1, tag: "button", rect: { x, y, w, h }, verified: true, adjusted: false, ...extra } };
};

const setUp = () => {
  calls = [];
  routes = { "/my/api/see/pick-capture": () => pickCapture() };
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    // JSON routes get a parsed body; a FormData body (the editor upload) passes through as is.
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    // The signal rides along non-enumerable: the StrictMode test reads it, and
    // every toEqual({ url, body }) on a call stays exact.
    const call = { url, body } as (typeof calls)[number];
    Object.defineProperty(call, "signal", { value: init?.signal, enumerable: false });
    // S7: the x-see-flight name rides along the same way.
    Object.defineProperty(call, "flight", { value: (init?.headers as Record<string, string> | undefined)?.["x-see-flight"], enumerable: false });
    calls.push(call);
    const route = routes[url];
    const reply = route ? route(body) : { success: false, error: "no route", code: "server" };
    // Like a real fetch: an aborted request rejects with an AbortError, also
    // while its (possibly pending) reply is still being read.
    const signal = init?.signal;
    const aborted = () => new DOMException("The operation was aborted.", "AbortError");
    if (signal?.aborted) throw aborted();
    const json = () =>
      signal
        ? new Promise((resolve, reject) => {
            signal.addEventListener("abort", () => reject(aborted()), { once: true });
            Promise.resolve(reply).then(resolve, reject);
          })
        : Promise.resolve(reply);
    return { ok: true, status: 200, json } as unknown as Response;
  }) as typeof fetch;
  originalMatchMedia = win().matchMedia;
  win().matchMedia = (query: string) => ({ matches: query === "(min-width: 1024px)", media: query, addEventListener() {}, removeEventListener() {} });
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  try {
    win().localStorage.removeItem("use-code-cli:selector-picker:recent");
    // Tests before §1b check the bare selector line; the context-image tests turn this back on.
    win().localStorage.setItem(ATTACH_KEY, "off");
  } catch {}
};
beforeEach(setUp);

const tearDown = () => {
  cleanIt({ withoutJsdom: true });
  // ChatInput persists its draft per session; a leftover draft would be
  // restored into the next test's textarea.
  window.sessionStorage.clear();
  globalThis.fetch = originalFetch;
  win().matchMedia = originalMatchMedia;
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else delete (navigator as any).clipboard;
  document.body.style.overflow = "";
  try { win().localStorage.removeItem(EDIT_KEY); } catch {}
  Object.assign(contextImageApi, originalContextApi);
};
afterEach(tearDown);

/**
 * Cases of one behaviour in one test. Each starts from the same clean state a
 * test of its own would have (pass the describe's own beforeEach as `setup`),
 * and names itself in a failure.
 */
const inTurn = async (rows: Record<string, () => Promise<void>>, setup: () => void = () => {}) => {
  for (const [n, [name, run]] of Object.entries(rows).entries()) {
    if (n > 0) {
      tearDown();
      setUp();
      setup();
    }
    await named(name, run);
  }
};
const asSheetMedia = () => {
  win().matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
};
/** The page capture with some of its fields, or of its reply's data, replaced. */
const captureWith = (extra: Reply, data: Reply = {}): Reply => {
  const r = pickCapture() as any;
  return { ...r, data: { ...r.data, ...data, capture: { ...r.data.capture, ...extra } } };
};

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });

/**
 * Fake layout for the image viewport (the test DOM has none): a container of
 * w×h CSS px whose content is the image at fit-to-width × zoom; scroll offsets
 * clamp like a browser's. `ratio` = image height / width.
 */
function fakeViewport(region: HTMLElement, opts: { w?: number; h?: number; ratio?: number } = {}) {
  const layout = { w: opts.w ?? 1280, h: opts.h ?? 800, ratio: opts.ratio ?? 0.625, sl: 0, st: 0 };
  const zoomNow = () => {
    const canvas = region.querySelector("[data-picker-canvas]") as HTMLElement | null;
    return canvas ? parseFloat(canvas.style.width) / 100 || 1 : 1;
  };
  const sw = () => layout.w * zoomNow();
  const sh = () => layout.w * layout.ratio * zoomNow();
  const clamp = (v: number, max: number) => Math.max(0, Math.min(v, Math.max(0, max)));
  Object.defineProperties(region, {
    clientWidth: { configurable: true, get: () => layout.w },
    clientHeight: { configurable: true, get: () => layout.h },
    clientLeft: { configurable: true, get: () => 0 },
    clientTop: { configurable: true, get: () => 0 },
    scrollWidth: { configurable: true, get: sw },
    scrollHeight: { configurable: true, get: sh },
    scrollLeft: { configurable: true, get: () => layout.sl, set: (v: number) => (layout.sl = clamp(v, sw() - layout.w)) },
    scrollTop: { configurable: true, get: () => layout.st, set: (v: number) => (layout.st = clamp(v, sh() - layout.h)) },
  });
  region.getBoundingClientRect = () => ({ left: 0, top: 0, width: layout.w, height: layout.h, right: layout.w, bottom: layout.h, x: 0, y: 0, toJSON() {} }) as DOMRect;
  return layout;
}

/**
 * Set by inStrictMode: open() renders the picker inside <React.StrictMode>, as
 * the app's hydrate entry does, so dev's double-invoked effects and updaters
 * run (an effect re-run after its cleanup must leave the picker working).
 */
let strictMode = false;
const inStrictMode = async (run: () => Promise<void>) => {
  strictMode = true;
  try {
    await run();
  } finally {
    strictMode = false;
  }
};

async function open(props: Partial<React.ComponentProps<typeof SelectorPicker>> = {}, viewport: { w?: number; h?: number; ratio?: number } = {}) {
  const onClose = mock(() => {});
  const onAppend = mock((_text: string, _what: "selector" | "image") => {});
  const picker = <SelectorPicker onClose={onClose} onAppend={onAppend} {...props} />;
  const { container } = render(strictMode ? <React.StrictMode>{picker}</React.StrictMode> : picker);
  await settle();
  const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector(s) as T | null;
  const button = (label: string) => Array.from(document.querySelectorAll("#selector-picker button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
  // The screenshot is shown at half size: 1280 display px for 2560 image px (dpr 2).
  const img = $<HTMLImageElement>("#selector-picker img");
  if (img) img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800, x: 0, y: 0, toJSON() {} }) as DOMRect;
  const regionEl = $("[data-picker-region]");
  const layout = regionEl ? fakeViewport(regionEl, viewport) : null;
  /** Client point for a doc point on the dpr-2 page capture scrolled to y=1200. */
  const at = (x: number, y: number) => ({ clientX: x, clientY: y - 1200 });
  const region = () => $("[data-picker-region]")!;
  const hoverAt = async (x: number, y: number) => {
    await act(() => { region().dispatchEvent(new (win().PointerEvent)("pointermove", { ...at(x, y), pointerType: "mouse", bubbles: true })); });
  };
  const clickAt = async (x: number, y: number) => {
    await act(() => { region().dispatchEvent(new (win().PointerEvent)("pointerdown", { ...at(x, y), pointerType: "mouse", bubbles: true })); });
    await act(() => { region().dispatchEvent(new (win().MouseEvent)("click", { ...at(x, y), button: 0, bubbles: true })); });
    await settle();
  };
  const type = async (value: string) => {
    const input = $<HTMLInputElement>("#selector-picker-field")!;
    const w = input.ownerDocument.defaultView as any;
    await act(() => {
      input.value = value;
      input.dispatchEvent(new w.Event("input", { bubbles: true }));
    }, 10);
  };
  const live = () => $("[data-picker-live]")?.textContent ?? "";
  return { container, onClose, onAppend, $, button, hoverAt, clickAt, type, live, region, layout };
}

describe("SelectorPicker V1 → V2 → V3", () => {
  it("opens with a fresh page capture, shows the screenshot and focuses it", async () => {
    const p = await open();
    expect(calls[0]).toEqual({ url: "/my/api/see/pick-capture", body: { mode: "page" } });
    expect(p.$<HTMLImageElement>("#selector-picker img")!.getAttribute("src")).toBe("/my/api/upload-list/see-1.png");
    expect(document.activeElement).toBe(p.region());
    expect(p.region().getAttribute("role")).toBe("application");
    // The fixture's document (2000px) is taller than its viewport (800px).
    expect(p.live()).toBe("Captured. Only the visible part of the page is captured.");
    expect(p.$("#selector-picker")!.className).toContain("w-[min(1024px,calc(100vw-2rem))]");
    expect(p.$("[data-freshness]")!.textContent).toContain("✓");
  });

  it("V2: hover draws a box with a read-only tag · size label (the dump's tag column) and no network", async () => {
    const tagged = nodes.map((n) => [...n.slice(0, 6), n[0] === idx('[data-testid="send"] > span') ? "span" : "div", ...n.slice(7)]);
    routes["/my/api/see/pick-capture"] = () => captureWith({}, { nodes: tagged });
    const p = await open();
    // The mount reads the tab list once (§3h); hover must add nothing on top.
    const before = calls.length;
    await p.hoverAt(1100, 1860);
    expect(p.$("[data-picker-box]")!.getAttribute("data-picker-box")).toBe("hover");
    // send label [1060,1852,164,32] → image px (2120,1304) → half scale.
    const style = p.$<HTMLElement>("[data-picker-box]")!.style;
    expect([style.left, style.top, style.width, style.height]).toEqual(["1060px", "652px", "164px", "32px"]);
    expect(p.$("[data-picker-tag]")!.textContent).toBe("span · 164×32");
    expect(p.$("[data-picker-tag]")!.querySelector("button")).toBeNull();
    expect(calls.length).toBe(before);
    expect(p.button("↑ Parent")!.disabled).toBe(true);
  });

  it("V2: ↑ before a pick walks true ancestry; the click keeps that refine", async () => {
    const p = await open();
    const send = idx('[data-testid="send"]');
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.hoverAt(1100, 1860);
    await act(() => { p.region().dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "ArrowUp", bubbles: true })); });
    expect(p.$<HTMLElement>("[data-picker-box]")!.style.width).toBe("228px");
    await p.clickAt(1100, 1860);
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/pick", body: { i: send, x: 1100, y: 1860 } });
  });

  it("S3e: a newer click aborts the pick still in flight; the aborted one shows no error", async () => {
    const p = await open();
    const send = idx('[data-testid="send"]');
    let n = 0;
    routes["/my/api/see/pick"] = (b) => (n++ === 0 ? (new Promise<Reply>(() => {}) as unknown as Reply) : pickReply(b.i ?? send));
    await p.clickAt(1100, 1860);
    await p.clickAt(1100, 1860);
    const picks = calls.filter((c) => c.url === "/my/api/see/pick");
    expect(picks.map((c) => c.signal?.aborted)).toEqual([true, false]);
    expect(p.$("[data-picker-box]")!.getAttribute("data-picker-box")).toBe("locked");
    // No error box, no "aborted" text anywhere: an aborted request is silent.
    expect(document.body.textContent).not.toContain("aborted");
    expect(p.$('[data-state="S8a"]')).toBeNull();
  });

  it("S3e (StrictMode): closing the picker aborts every see call still in flight", async () => {
    await inStrictMode(async () => {
      const p = await open({ liveCountDebounceMs: 20 });
      const pending = () => new Promise<Reply>(() => {}) as unknown as Reply;
      routes["/my/api/see/pick"] = pending;
      routes["/my/api/see/rect"] = pending;
      routes["/my/api/see/capture"] = pending;
      await p.clickAt(1100, 1860);
      await p.type("#x");
      await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
      await act(async () => { p.button("Capture page")!.click(); });
      const inFlight = (url: string) => calls.filter((c) => c.url === url && !c.signal?.aborted);
      expect(inFlight("/my/api/see/pick")).toHaveLength(1);
      expect(inFlight("/my/api/see/rect")).toHaveLength(1);
      expect(inFlight("/my/api/see/capture")).toHaveLength(1);
      cleanIt({ withoutJsdom: true });
      for (const url of ["/my/api/see/pick", "/my/api/see/rect", "/my/api/see/capture"]) {
        expect([url, inFlight(url).length]).toEqual([url, 0]);
      }
    });
  });

  it("V3: click picks with i+x+y, locks the box, fills the field, and Add appends without a count call", async () => {
    const p = await open();
    const label = idx('[data-testid="send"] > span');
    routes["/my/api/see/pick"] = (b) => pickReply(b.i ?? label, { kind: "structural" });
    await p.clickAt(1100, 1860);
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/pick", body: { i: label, x: 1100, y: 1860 } });
    expect(p.$("[data-picker-box]")!.getAttribute("data-picker-box")).toBe("locked");
    expect(p.$("[data-picker-tag]")!.textContent).toBe('[data-testid="send"] > span');
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe('[data-testid="send"] > span');
    expect(p.$('[data-state="V3"]')!.textContent).toContain("Works, but may break when layout changes.");
    expect(p.$('[data-kind-badge="css"]')).toBeTruthy();
    expect(p.live()).toBe('Picked [data-testid="send"] > span, measurable, 1 match.');
    // Locked: moving the mouse does not re-hover.
    await p.hoverAt(100, 1300);
    expect(p.$("[data-picker-box]")!.getAttribute("data-picker-box")).toBe("locked");
    // A plain verified pick carries no caption.
    expect(p.$("[data-shadow-host]")).toBeNull();
    expect(p.$("[data-unverified]")).toBeNull();
    await act(() => { p.button("Add to message")!.click(); });
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock(`use-code-cli see '[data-testid="send"] > span'`), "selector");
    expect(calls.some((c) => c.url === "/my/api/see/count")).toBe(false);
  });

  it("Parent/Child act on the locked pick with i only (never V3a), and Capture follows the pick", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    routes["/my/api/see/capture"] = (b) => ({ success: true, data: { path: "/u/see-3.png", url: "/my/api/upload-list/see-3.png", marker: "[image: /u/see-3.png]", mode: "element", selector: b.selector, rect: { x: 1028, y: 1840, width: 228, height: 56 }, dpr: 2, pixels: { width: 456, height: 112 } } });
    const form = idx('[data-testid="composer"]');
    await p.clickAt(1040, 1845); // inside send's box, outside the span's
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe('[data-testid="send"]');
    expect(p.button("↓ Child")!.disabled).toBe(true); // innermost already
    await act(() => { p.button("↑ Parent")!.click(); });
    await settle();
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/pick", body: { i: form } });
    expect(p.$("[data-adjusted]")).toBeNull();
    // The field now holds the parent's selector, so Capture asks for the parent.
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe('[data-testid="composer"]');
    await act(async () => { p.button("Capture ▶")!.click(); });
    await settle();
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/capture", body: { selector: '[data-testid="composer"]' } });
    // And back down to the child.
    await act(() => { p.button("↓ Child")!.click(); });
    await settle();
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe('[data-testid="send"]');
  });

  it("V3a: an adjusted pick says so and re-roots Parent at the element on top", async () => {
    const p = await open();
    const span = idx("#toast > span");
    routes["/my/api/see/pick"] = (b) => (b.x !== undefined ? pickReply(span, { adjusted: true, kind: "structural" }) : pickReply(b.i));
    await p.clickAt(950, 1340); // the naive hit is the hidden inline <code>
    expect(calls.at(-1)!.body).toEqual({ i: idx("#transcript > article:nth-of-type(9) code"), x: 950, y: 1340 });
    expect(p.$('[data-state="V3a"]')!.textContent).toContain("Adjusted to the element actually on top.");
    await act(() => { p.button("↑ Parent")!.click(); });
    await settle();
    // F2: true ancestry from the toast text is #toast, not the article <p>.
    expect(calls.at(-1)!.body).toEqual({ i: idx("#toast") });
  });

  it("a pick on an open shadow host keeps the host pick and captions it honestly (OQ-9 stage 1)", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i, { shadowHost: true });
    await p.clickAt(1100, 1860);
    expect(p.$('[data-state="V3"]')).toBeTruthy();
    expect(p.$("[data-shadow-host]")!.textContent).toContain("This is a shadow host — elements inside its shadow root are not selectable.");
    expect(p.$("[data-adjusted]")).toBeNull();
    // Informational only: the field, the pick and Add are unaffected.
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).not.toBe("");
    expect(p.button("Add to message")!.disabled).toBe(false);
  });

});

describe("spec v3.3 follow-ups", () => {

  it("a pick scrolls the image viewport (only) so the locked box is visible, nearest-style", async () => {
    // A 300px-tall viewport: the Send label sits at display y 652..684, below the fold.
    const p = await open({}, { h: 300 });
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.clickAt(1100, 1860);
    expect(p.layout!.st).toBe(652 + 32 - 300);
    expect(p.layout!.sl).toBe(0);
  });

  it("centre seed: with no pointer, the first arrow seeds the centre; then ↑ and Enter work", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    const key = (k: string) => act(() => { p.region().dispatchEvent(new (win().KeyboardEvent)("keydown", { key: k, bubbles: true })); });
    await key("ArrowDown");
    await settle();
    expect(p.live()).toBe("Keyboard picking starts at the centre; use ↑/↓ to change element.");
    // Image centre (1280, 800) px → doc (640, 1600): article 11, 1200×130.
    expect(p.$("[data-picker-tag]")!.textContent).toBe("div · 1200×130");
    await key("ArrowUp");
    expect(p.$("[data-picker-tag]")!.textContent).toBe("div · 1280×1736"); // #transcript
    await key("Enter");
    await settle();
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/pick", body: { i: idx("#transcript"), x: 640, y: 1600 } });
  });
});

describe("preview scroll + zoom (long pages, OQ-11 interim)", () => {
  const fullCapture = (scrollY = 0): Reply => {
    const r = pickCapture() as any;
    return { ...r, data: { ...r.data, capture: { ...r.data.capture, mode: "full", dpr: 1, scroll: { x: 0, y: scrollY } }, scrollAfter: { x: 0, y: scrollY } } };
  };
  const wheel = (el: Element, init: Record<string, unknown>) => {
    const e = new (win().WheelEvent)("wheel", { bubbles: true, cancelable: true, ...init });
    // The test DOM's WheelEvent drops modifier keys from its init dict.
    for (const k of ["ctrlKey", "metaKey", "altKey", "shiftKey", "clientX", "clientY"]) if (init[k] !== undefined && e[k] !== init[k]) Object.defineProperty(e, k, { value: init[k] });
    el.dispatchEvent(e);
    return e;
  };
  const key = (el: Element, k: string, extra: Record<string, unknown> = {}) => {
    const e = new (win().KeyboardEvent)("keydown", { key: k, bubbles: true, cancelable: true, ...extra });
    if (extra.shiftKey && !e.shiftKey) Object.defineProperty(e, "shiftKey", { value: true });
    el.dispatchEvent(e);
  };
  const ptr = (p: Awaited<ReturnType<typeof open>>, type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
    act(() => { p.region().dispatchEvent(new (win().PointerEvent)(type, { clientX: x, clientY: y, bubbles: true, button: 0, pointerType: "mouse", pointerId: 1, ...extra })); });

  it("ctrl/⌘+wheel zooms around the cursor: the element under the pointer stays under it, and a pick there sends the same doc point", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    // Cursor over the Send label: doc (1100, 1860) = client (1100, 660) at fit.
    await act(() => { wheel(p.region(), { deltaY: -400, ctrlKey: true, clientX: 1100, clientY: 660 }); });
    await settle();
    expect(p.$("[data-zoom]")!.textContent).toBe(`${Math.round(Math.exp(1) * 100)}%`);
    expect(p.layout!.sl).toBeGreaterThan(0);
    expect(p.layout!.st).toBeGreaterThan(0);
    await p.hoverAt(1100, 1860); // same client point
    expect(p.$("[data-picker-tag]")!.textContent).toBe("div · 164×32");
    await p.clickAt(1100, 1860);
    const body = calls.at(-1)!.body;
    expect(body.i).toBe(idx('[data-testid="send"] > span'));
    expect(body.x).toBeCloseTo(1100, 6);
    expect(body.y).toBeCloseTo(1860, 6);
  });

  it("Alt+wheel stays ancestry refine and wins over ctrl (checked first); plain wheel is left to native scroll", async () => {
    const p = await open();
    await p.hoverAt(1100, 1860);
    let both!: WheelEvent;
    await act(() => { both = wheel(p.region(), { deltaY: -100, altKey: true, ctrlKey: true }); });
    expect(both.defaultPrevented).toBe(true);
    expect(p.$("[data-zoom]")!.textContent).toBe("100%");
    expect(p.$<HTMLElement>("[data-picker-box]")!.style.width).toBe("228px");
    let plain!: WheelEvent;
    await act(() => { plain = wheel(p.region(), { deltaY: 100 }); });
    expect(plain.defaultPrevented).toBe(false);
    expect(p.$<HTMLElement>("[data-picker-box]")!.style.width).toBe("228px"); // no refine either
  });

  it("header zoom controls: 44px labelled −/+/Fit, % readout, bounds down to the 25% floor", async () => {
    const p = await open();
    const out = p.$<HTMLButtonElement>('button[aria-label="Zoom out"]')!;
    const inn = p.$<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    const fit = p.$<HTMLButtonElement>('button[aria-label="Fit to width"]')!;
    for (const b of [out, inn, fit]) expect(b.className).toContain("min-h-11");
    // At fit-to-width only Fit itself is spent: zooming out below 100% is allowed.
    expect([out.disabled, fit.disabled, inn.disabled]).toEqual([false, true, false]);
    await act(() => { inn.click(); });
    await act(() => { inn.click(); });
    expect(p.$("[data-zoom]")!.textContent).toBe("150%"); // round stops: 100 -> 125 -> 150
    expect(p.$<HTMLElement>("[data-picker-canvas]")!.style.width).toBe("150%");
    await act(() => { fit.click(); });
    expect(p.$("[data-zoom]")!.textContent).toBe("100%");
    for (let i = 0; i < 5; i++) await act(() => { out.click(); });
    expect(p.$("[data-zoom]")!.textContent).toBe("25%");
    expect(p.$<HTMLElement>("[data-picker-canvas]")!.style.width).toBe("25%");
    expect(out.disabled).toBe(true);
  });

  it("keyboard parity on the screenshot: + / − / 0 zoom, PageDown/Home scroll, Shift+arrows pan; plain ↑ stays ancestry", async () => {
    const p = await open({}, { h: 300 });
    await act(() => { key(p.region(), "+"); });
    expect(p.$("[data-zoom]")!.textContent).toBe("125%");
    await act(() => { key(p.region(), "PageDown"); });
    expect(p.layout!.st).toBeGreaterThan(0);
    await act(() => { key(p.region(), "Home"); });
    expect([p.layout!.sl, p.layout!.st]).toEqual([0, 0]);
    await act(() => { key(p.region(), "ArrowRight", { shiftKey: true }); });
    await act(() => { key(p.region(), "ArrowDown", { shiftKey: true }); });
    expect([p.layout!.sl, p.layout!.st]).toEqual([40, 40]);
    expect(p.$("[data-picker-box]")).toBeNull(); // Shift+↓ panned, it did not seed/refine
    await act(() => { key(p.region(), "-"); });
    await act(() => { key(p.region(), "0"); });
    expect(p.$("[data-zoom]")!.textContent).toBe("100%");
  });

  it("drag pans whenever the image overflows (even at 1x), with grabbing cursor; the drag never picks, a still click does", async () => {
    const p = await open({}, { h: 300 }); // 800px-tall image in a 300px viewport
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await ptr(p, "pointerdown", 500, 200);
    await ptr(p, "pointermove", 500, 195, { buttons: 1 }); // 5px: under the 10px slop
    expect(p.layout!.st).toBe(0);
    await ptr(p, "pointermove", 500, 140, { buttons: 1 });
    expect(p.layout!.st).toBe(60);
    expect(p.region().className).toContain("cursor-grabbing");
    await ptr(p, "pointerup", 500, 140);
    await act(() => { p.region().dispatchEvent(new (win().MouseEvent)("click", { clientX: 500, clientY: 140, button: 0, bubbles: true })); });
    await settle();
    expect(calls.some((c) => c.url === "/my/api/see/pick")).toBe(false);
    expect(p.region().className).toContain("cursor-crosshair");
    // A click without movement picks, at the scrolled point: client y 140 + scroll 60 = display 200
    // -> image 400 (fit 0.5) -> doc 400/2 + page scroll 1200 = 1400.
    await ptr(p, "pointerdown", 500, 140);
    await ptr(p, "pointerup", 500, 140);
    await act(() => { p.region().dispatchEvent(new (win().MouseEvent)("click", { clientX: 500, clientY: 140, button: 0, bubbles: true })); });
    await settle();
    expect(calls.at(-1)!.body).toMatchObject({ x: 500, y: 1400 });
  });

  it("long page: a page capture shows the cut-off hint; Scan full page re-runs V1 in full mode in place", async () => {
    const p = await open();
    const hint = p.$("[data-cut-off]")!;
    expect(hint.textContent).toContain("Only the visible part of the page is captured.");
    routes["/my/api/see/pick-capture"] = () => fullCapture();
    const scanFull = p.button("Scan full page")!;
    // OQ-16: "Scan" (not "Capture"), and the accessible name contains the visible label (WCAG 2.5.3).
    expect(scanFull.getAttribute("aria-label")).toBe("Scan full page to pick below the fold");
    expect(scanFull.getAttribute("aria-label")!.startsWith(scanFull.textContent!.trim())).toBe(true);
    expect(p.button("Capture full page")).toBeUndefined();
    await act(() => { scanFull.click(); });
    await settle();
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/pick-capture", body: { mode: "full" } });
    expect(p.$("[data-cut-off]")).toBeNull();
    expect(p.live()).toBe("Captured.");
    // Rescan keeps the mode.
    await act(() => { p.button("Rescan")!.click(); });
    await settle();
    expect(calls.at(-1)!.body).toEqual({ mode: "full" });
  });

  it("an incomplete picture shows the capture tool's own warning, and the message carries it; a tall one that is whole shows none", async () => {
    const CUT = "The picture is incomplete: it shows 2560x65500 px of 2560x70000 px, from the top left (a JPEG cannot hold more).";
    const p = await open();
    for (const [name, warning] of [["incomplete", CUT], ["tall and whole", undefined]] as const) await named(name, async () => {
      const size = { width: 2560, height: warning ? 65_500 : 70_000 };
      const r = pickCapture() as any;
      routes["/my/api/see/pick-capture"] = () => ({ ...r, data: { ...r.data, capture: { ...r.data.capture, mode: "full", doc: { w: 1280, h: 35_000 }, ...size, warning } } });
      routes["/my/api/see/capture"] = () => ({ success: true, data: { path: "/u/see-2.png", url: "/u/see-2.png", marker: "[image: /u/see-2.png]", mode: "full", ...size, warning } });
      await act(() => { p.button("Rescan")!.click(); });
      await settle();
      expect(p.$("[data-scan-warning]")?.textContent).toBe(warning);
      expect(p.live()).toBe(warning ? `Captured. ${warning}` : "Captured.");
      await act(() => { p.button("Capture full")!.click(); });
      await settle();
      expect(p.$("[data-result-warning]")?.textContent).toBe(warning);
      await act(async () => { p.button("Add to message")!.click(); });
      const block = "Full-page capture (from the selector picker):\n- Screenshot: [image: /u/see-2.png]";
      expect(p.onAppend.mock.calls.at(-1)).toEqual([warning ? `${block}\n- Note: ${warning}` : block, "image"]);
      await act(() => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
      await settle();
    });
  });

  it("S8d-full: Scan full page over the 10 MB limit shows the final copy; Scan visible part re-runs page mode; Type a selector focuses the field", async () => {
    const p = await open();
    const msg = "Image is 14.2 MB; the limit is 10 MB. Use --selector to capture one element, or a smaller viewport.";
    routes["/my/api/see/pick-capture"] = (b) => (b.mode === "full" ? { success: false, code: "too-large", error: msg } : pickCapture());
    await act(() => { p.button("Scan full page")!.click(); });
    await settle();
    const box = p.$('[data-error-state="S8d-full"]')!;
    const lines = Array.from(box.children).map((c) => c.textContent);
    expect(lines.slice(0, 4)).toEqual([
      "This page is too long to scan at once.",
      "The full-page image would be over the 10 MB limit. Text pages usually fit up to about 15,000 px tall; pages with many images reach the limit much sooner.",
      "Scroll the page in your browser to the part you need, then choose Scan visible part. Or type a selector.",
      msg,
    ]);
    expect(p.$("[data-picker-alert]")!.textContent).toBe("This page is too long to scan at once.");
    expect(p.button("Retry")).toBeUndefined();
    const visible = p.button("Scan visible part")!;
    expect(visible.className).toContain("bg-accent-collaboration"); // primary
    await act(() => { p.button("Type a selector")!.click(); });
    expect(document.activeElement).toBe(p.$("#selector-picker-field"));
    await act(() => { visible.click(); });
    await settle();
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/pick-capture", body: { mode: "page" } });
    expect(p.$('[data-error-state="S8d-full"]')).toBeNull();
    expect(p.$("[data-picker-region]")).toBeTruthy();
  });

  it("full capture below the fold: scrolled pick maps to doc px, and an unverified pick outside the viewport says so (no V3a)", async () => {
    routes["/my/api/see/pick-capture"] = () => fullCapture(0);
    const p = await open({}, { h: 800, ratio: 2000 / 1280 }); // dpr 1: 1280×2000 image, fit 1
    routes["/my/api/see/pick"] = (b) => pickReply(b.i, { verified: false });
    await act(() => { p.region().scrollTop = 5000; }); // clamps at the bottom: 2000 - 800
    expect(p.layout!.st).toBe(1200);
    // client (1100, 660) + scroll 1200 = doc (1100, 1860): the Send label.
    await ptr(p, "pointerdown", 1100, 660);
    await act(() => { p.region().dispatchEvent(new (win().MouseEvent)("click", { clientX: 1100, clientY: 660, button: 0, bubbles: true })); });
    await settle();
    expect(calls.at(-1)!.body).toEqual({ i: idx('[data-testid="send"] > span'), x: 1100, y: 1860 });
    expect(p.$("[data-unverified]")!.textContent).toBe("Not verified (outside the visible area)");
    expect(p.live()).toBe('Picked [data-testid="send"] > span, measurable, 1 match, not verified.');
    expect(p.$("[data-adjusted]")).toBeNull();
  });

  it("touch: two fingers pinch-zoom this image and never pick; one finger pans before the hold", async () => {
    const p = await open({}, { h: 300 });
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    const t = (type: string, id: number, x: number, y: number) =>
      act(() => { p.region().dispatchEvent(new (win().PointerEvent)(type, { clientX: x, clientY: y, pointerType: "touch", pointerId: id, bubbles: true })); });
    await t("pointerdown", 1, 400, 150);
    await t("pointerdown", 2, 600, 150);
    await t("pointermove", 1, 300, 150);
    await t("pointermove", 2, 700, 150);
    await settle();
    expect(p.$("[data-zoom]")!.textContent).toBe("200%");
    await t("pointerup", 1, 300, 150);
    await t("pointerup", 2, 700, 150);
    await act(async () => { await new Promise((r) => setTimeout(r, 340)); });
    expect(calls.some((c) => c.url === "/my/api/see/pick")).toBe(false);
    // One finger moving past the slop before 300ms pans the (now zoomed) image.
    const st = p.layout!.st;
    await t("pointerdown", 3, 500, 250);
    await t("pointermove", 3, 500, 150);
    expect(p.layout!.st).toBe(st + 100);
    await t("pointerup", 3, 500, 150);
    await settle();
    expect(calls.some((c) => c.url === "/my/api/see/pick")).toBe(false);
    expect(p.region().className).toContain("[touch-action:none]");
  });
});

describe("V4: the page may have changed - advisory only, never blocks (P5)", () => {
  const ADVISORY = "The page may have changed since this capture. Rescan for a fresh one.";

  it("scroll moved between dump and screenshot: a note; pick, Capture, Add and the live count still work; only Rescan clears it", async () => {
    routes["/my/api/see/pick-capture"] = () => pickCapture({ x: 0, y: 1150 });
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    const p = await open({ liveCountDebounceMs: 20 });
    const note = p.$('[data-state="V4"]')!;
    expect(note.textContent).toContain(ADVISORY);
    expect(note.getAttribute("role")).toBe("note");
    expect(p.live()).toBe("The page may have changed. Rescan for a fresh capture.");
    // Not an error that stops the user: the still is pickable as it is.
    expect(p.region().className).toContain("cursor-crosshair");
    expect(p.region().className).not.toContain("cursor-not-allowed");
    await p.clickAt(1100, 1860);
    expect(calls.some((c) => c.url === "/my/api/see/pick")).toBe(true);
    expect(p.$('[data-state="V3"]')).toBeTruthy();
    expect(p.button("Capture page")!.disabled).toBe(false);
    expect(p.button("Capture full")!.disabled).toBe(false);
    expect(p.button("Add to message")!.disabled).toBe(false);
    await act(() => { p.button("Add to message")!.click(); });
    expect(p.onAppend).toHaveBeenCalled();
    // The live count and its boxes are drawn on the capture as it is.
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 2, rects: [{ x: 1060, y: 1852, w: 164, h: 32 }] } });
    await p.type("button");
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    await act(async () => { win().dispatchEvent(new (win() as any).Event("resize")); });
    expect(p.$("#selector-picker-field-note")!.textContent).toContain("2 matches");
    expect(document.querySelectorAll('[data-picker-box="advisory"]')).toHaveLength(1);
    await act(() => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await settle();
    expect(p.$('[data-state="V4"]')).toBeTruthy();
    routes["/my/api/see/pick-capture"] = () => pickCapture();
    const scans = () => calls.filter((c) => c.url === "/my/api/see/pick-capture").length;
    const before = scans();
    await act(async () => { (p.$('[data-state="V4"] button') as HTMLButtonElement).click(); });
    await settle();
    expect(scans()).toBe(before + 1);
    expect(p.$('[data-state="V4"]')).toBeNull();
  });

  it("a moved element after the pick shows the note; the pick, Capture and Add stay on", async () => {
    const p = await open();
    const send = idx('[data-testid="send"]');
    routes["/my/api/see/pick"] = () => pickReply(send, { rect: { x: 1028, y: 1700, w: 228, h: 56 } });
    await p.clickAt(1100, 1845);
    expect(p.$('[data-state="V4"]')!.textContent).toContain(ADVISORY);
    expect(p.$('[data-state="V3"]')).toBeTruthy();
    expect(p.button("Capture ▶")!.disabled).toBe(false);
    expect(p.button("Add to message")!.disabled).toBe(false);
    await act(() => { p.button("Add to message")!.click(); });
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock(`use-code-cli see '[data-testid="send"]'`), "selector");
  });
});

describe("Add to message: exact append strings", () => {

  it("§3f: a shadow pick shows the >>> path, a content-only badge, and appends the shadow comment", async () => {
    const p = await open();
    // The API ranks the inner element in its own root and returns the cross-root display path.
    routes["/my/api/see/pick"] = (b) => pickReply(b.i, { selector: "#inner-btn", kind: "id", shadowSelector: "#host >>> #inner-btn", appendSelector: "#host >>> #inner-btn" });
    await p.clickAt(1100, 1860);
    // The V3 card shows the shadow path, not the bare per-root CSS.
    expect(p.$('[data-state="V3"]')!.textContent).toContain("#host >>> #inner-btn");
    // Flipped (§3f.9.9): a >>> path is measurable now, so the badge renders in
    // its measurable form (the "shadow" kind only labels the content-only state).
    expect(p.$('[data-kind-badge="css"]')).toBeTruthy();
    expect(p.$('[data-kind-badge="css"]')!.textContent).toContain("Measurable · CSS");
    // No pinned content-only notice: the path is measurable.
    expect(p.$("[data-ref-notice]")).toBeNull();
    await act(() => { p.button("Add to message")!.click(); });
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock("use-code-cli see '#host >>> #inner-btn'"), "selector");
    // A >>> path is never count-checked (P1 degrades to not-checked, §3f.6).
    expect(calls.some((c) => c.url === "/my/api/see/count")).toBe(false);
  });

  it("the capture's tab is appended as --tab N, so the command targets the same tab", async () => {
    const pickAndAdd = async () => {
      const p = await open();
      routes["/my/api/see/pick"] = (b) => pickReply(b.i);
      await p.clickAt(1100, 1860);
      await act(() => { p.button("Add to message")!.click(); });
      return p.onAppend;
    };
    const run = (tab: number) => `use-code-cli see --tab ${tab} '[data-testid="send"] > span'`;
    const pageUrl = "http://localhost:3000/my/session/abc";
    await inTurn({
      "by the focused tab's URL, with the source folder under Page": async () => {
        routes["/my/api/see/tabs"] = () => ({ success: true, data: { tabs: [{ index: 2, titleFragment: "my/session/abc", focused: true }, { index: 3, titleFragment: "Example", focused: false }], focused: 2, focusedUrl: pageUrl } });
        routes["/my/api/see/pick-capture"] = () => captureWith({ pageUrl, source: "/repo/src/web/my/session/[name]/" });
        expect(await pickAndAdd()).toHaveBeenCalledWith(pickBlock(run(2), { page: `${pageUrl} (browser tab 2)` }) + "\n- Source: /repo/src/web/my/session/[name]/", "selector");
      },
      // The peer's case: /tabs is unreachable, so no pin, no focused URL, no rows.
      "from the capture itself, even when the tab list never loaded": async () => {
        routes["/my/api/see/tabs"] = () => ({ success: false, code: "unreachable", error: "No browser connected" });
        routes["/my/api/see/pick-capture"] = () => captureWith({}, { tab: 3 });
        expect(await pickAndAdd()).toHaveBeenCalledWith(pickBlock(run(3)), "selector");
      },
    });
  });

  it("an ambiguous pick shows S5 and appends the P6 comment with the pick-time N", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = () => ({ success: true, data: { i: 6, selector: "nav a", kind: "ambiguous", matchCount: 3, tag: "a", rect: { x: 1008, y: 12, w: 116, h: 40 }, verified: true, adjusted: false } });
    await p.clickAt(1100, 1860);
    expect(p.$('[data-state="S5"]')!.textContent).toContain("This selector matches 3 elements. Every match is boxed on the screenshot; the capture takes the first match.");
    await act(() => { p.button("Add to message")!.click(); });
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock("use-code-cli see 'nav a'", { tail: " (matches 3 elements; first is used)" }), "selector");
  });

  it("typed CSS runs get count first (P1): N>1 → P6 comment; 0 → S6, append blocked, Add anyway appends the P7 comment", async () => {
    const p = await open();
    routes["/my/api/see/count"] = () => ({ success: true, data: { count: 4 } });
    await p.type("button.primary");
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.onAppend.mock.calls).toEqual([[pickBlock("use-code-cli see 'button.primary'", { tail: " (matches 4 elements; first is used)" }), "selector"]]);
    p.onAppend.mockClear();
    routes["/my/api/see/count"] = () => ({ success: true, data: { count: 0 } });
    await p.type("#send-btn");
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/count", body: { selector: "#send-btn" } });
    expect(p.onAppend).not.toHaveBeenCalled();
    expect(p.$('[data-state="S6"]')!.textContent).toContain('No element matches selector "#send-btn".');
    expect(p.$("#selector-picker-field")!.getAttribute("aria-invalid")).toBe("true");
    expect(p.button("Add to message")!.disabled).toBe(true);
    await act(() => { p.button("Add anyway")!.click(); });
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock("use-code-cli see '#send-btn'", { tail: " (no match when added)" }), "selector");
  });

  it("a count check still in flight never appends after Clear or a field edit (P3)", async () => {
    const p = await open();
    let release: (reply: Reply) => void = () => {};
    routes["/my/api/see/count"] = () => new Promise<Reply>((r) => (release = r)) as unknown as Reply;
    await p.type("button.primary");
    await act(async () => { p.button("Add to message")!.click(); });
    await p.type("button.other");
    await act(async () => { release({ success: true, data: { count: 1 } }); });
    await settle();
    expect(p.onAppend).not.toHaveBeenCalled();

    await act(async () => { p.button("Add to message")!.click(); });
    await act(async () => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await act(async () => { release({ success: true, data: { count: 1 } }); });
    await settle();
    expect(p.onAppend).not.toHaveBeenCalled();
  });

  it("a capture still in flight shows no result after Clear", async () => {
    const p = await open();
    let release: (reply: Reply) => void = () => {};
    routes["/my/api/see/capture"] = () => new Promise<Reply>((r) => (release = r)) as unknown as Reply;
    await p.type("#send-btn");
    await act(async () => { p.button("Capture page")!.click(); });
    await act(async () => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await act(async () => { release({ success: true, data: { path: "/u/p.png", url: "/u/p.png", marker: "[image: /u/p.png]", mode: "page" } }); });
    await settle();
    expect(p.$('[data-state="S7c"]')).toBeNull();
    expect(p.button("Capture page")!.disabled).toBe(false);
  });

  it("@ref: pinned notice, content-only comment, no count check; Copy command copies the runnable line and says when it fails", async () => {
    const written: string[] = [];
    const clipboard = (writeText: (text: string) => Promise<void>) => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    clipboard(async (text) => { written.push(text); });
    const p = await open();
    await p.type("@e12");
    expect(p.$('[data-kind-badge="ref"]')).toBeTruthy();
    expect(p.$("[data-ref-notice]")!.textContent).toContain("Content only.");
    expect(p.button("Capture (content only) ▶")).toBeTruthy();
    await act(() => { p.button("Copy command")!.click(); });
    expect(written).toEqual(["use-code-cli see '@e12'  # content only: no size check"]);
    await act(async () => { p.button("Add to message")!.click(); });
    expect(calls.some((c) => c.url === "/my/api/see/count")).toBe(false);
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock("use-code-cli see '@e12'", { tail: " (content only, no size check)" }), "selector");
    expect(document.body.textContent).not.toContain("Copy failed");
    clipboard(async () => { throw new Error("denied"); });
    await act(() => { p.button("Copy command")!.click(); });
    // The alert is announced on a 30ms timer, outside act.
    await settle();
    expect(document.body.textContent).toContain("Copy failed");
  });

  it("remembers the last selector under Recent for the next open (P4), without restoring the pick", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.clickAt(1100, 1860);
    await act(() => { p.button("Add to message")!.click(); });
    cleanIt({ withoutJsdom: true });
    calls = [];
    const q = await open();
    expect(calls[0]!.url).toBe("/my/api/see/pick-capture");
    expect(q.$('[data-state="V3"]')).toBeNull();
    const recent = document.querySelector('[aria-label^="Use recent selector"]') as HTMLButtonElement;
    expect(recent.textContent).toBe('[data-testid="send"] > span');
    await act(() => { recent.click(); });
    expect(q.$<HTMLInputElement>("#selector-picker-field")!.value).toBe('[data-testid="send"] > span');
  });
});

describe("§3a.1 live count + §3a.2 advisory boxes while typing (OQ-24, OQ-25)", () => {
  /**
   * D2's debounce is 400ms in the app. Only this section drives it shorter: it is
   * the only one that waits for the probe, so the saving is here and nowhere else
   * gets a probe interleaved into its request log. The window is still real time,
   * so the "never fires" assertions keep their meaning.
   */
  const FAST_DEBOUNCE = 50;
  const openFast = (props: Partial<React.ComponentProps<typeof SelectorPicker>> = {}) => open({ liveCountDebounceMs: FAST_DEBOUNCE, ...props });
  const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  /**
   * Wait for the debounced probe to actually land, instead of sleeping past the
   * 400ms window. A fixed 450ms margin is only 50ms of slack: under load the
   * timer can fire late, which would make the "never fires" assertions below
   * pass vacuously. Poll the observable outcome, then let the render settle.
   */
  const waitForProbe = async (count = 1) => {
    for (let i = 0; i < 100 && probeCalls().length < count; i++) await wait(10);
    await settle();
  };
  /**
   * For the "must not fire" cases: wait past the window instead of polling for a
   * probe that should never arrive (waitForProbe would burn its whole budget).
   */
  const waitPastProbe = async () => { await wait(FAST_DEBOUNCE * 3); await settle(); };
  // The live probe is one request that answers count AND rects (OQ-25 D2).
  const probeCalls = () => calls.filter((c) => c.url === "/my/api/see/rect");
  // Add's authoritative pre-check stays the count route (D3 unchanged).
  const countCalls = () => calls.filter((c) => c.url === "/my/api/see/count");
  const note = () => document.querySelector("#selector-picker-field-note")!.textContent ?? "";
  const boxes = () => Array.from(document.querySelectorAll('[data-picker-box="advisory"]')) as HTMLElement[];
  /**
   * The test DOM has no layout engine: `open()` installs a fake viewport after the
   * mount effect has already measured, and a typed selector sends no pointer event
   * (hover runs `measure` on every move). One resize event is what a real browser
   * gets from onLoad/ResizeObserver, so the still has a scale before boxes draw.
   */
  const remeasure = async () => { await act(async () => { win().dispatchEvent(new (win() as any).Event("resize")); }); };
  // The fixture still: dpr 2, scrolled to y=1200, drawn at half its pixel size, so
  // a doc rect maps to a display box at (x, y−1200) with the same w/h.
  const onStill = { x: 1060, y: 1852, w: 164, h: 32 };

  it("D2/D4: debounce collapses N keystrokes to one request; 'Checking…', then the match text and the S5 caution", async () => {
    const p = await openFast();
    let release: (reply: Reply) => void = () => {};
    routes["/my/api/see/rect"] = () => new Promise<Reply>((r) => (release = r)) as unknown as Reply;
    await p.type("bu");
    await p.type("but");
    await p.type("button");
    expect(probeCalls()).toHaveLength(0); // nothing before the window closes
    await waitForProbe();
    expect(probeCalls()).toEqual([{ url: "/my/api/see/rect", body: { selector: "button" } }]);
    expect(note()).toContain("Checking…");
    await act(async () => { release({ success: true, data: { count: 3, rects: [] } }); });
    await settle();
    expect(note()).toContain("3 matches");
    expect(p.$('[data-state="S5"]')!.textContent).toContain("This selector matches 3 elements. Every match is boxed on the screenshot; the capture takes the first match.");
    // Advisory only: the count never disables Add.
    expect(p.button("Add to message")!.disabled).toBe(false);
    // No second request: count and rects come from the one answer.
    expect(countCalls()).toHaveLength(0);
  });

  it("D2: a response for old text is dropped: neither its count nor its boxes label the new text", async () => {
    const p = await openFast();
    let release: (reply: Reply) => void = () => {};
    routes["/my/api/see/rect"] = () => new Promise<Reply>((r) => (release = r)) as unknown as Reply;
    await p.type("#old");
    await waitForProbe();
    expect(probeCalls()).toHaveLength(1);
    await p.type("#new");
    await act(async () => { release({ success: true, data: { count: 0, rects: [onStill] } }); });
    await settle();
    await remeasure();
    expect(boxes()).toHaveLength(0);
    expect(p.$("[data-live-count]")).toBeNull();
    expect(note()).not.toContain("0 matches");
    expect(p.$('[data-state="S6"]')).toBeNull();
    expect(p.$("#selector-picker-field")!.getAttribute("aria-invalid")).toBeNull();
  });

  it("S3e: a superseded live-count probe is ABORTED (not just ignored), and shows no error", async () => {
    const p = await openFast();
    routes["/my/api/see/rect"] = () => new Promise<Reply>(() => {}) as unknown as Reply;
    await p.type("#old");
    await waitForProbe();
    const first = probeCalls()[0]!;
    expect(first.signal?.aborted).toBe(false);
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 2, rects: [] } });
    await p.type("#new");
    // The keystroke aborts the old probe at once, before the new window closes.
    expect(first.signal?.aborted).toBe(true);
    await waitForProbe(2);
    expect(probeCalls().map((c) => [c.body.selector, c.signal?.aborted])).toEqual([["#old", true], ["#new", false]]);
    expect(note()).toContain("2 matches");
    expect(p.$("#selector-picker-field")!.getAttribute("aria-invalid")).toBeNull();
    expect(p.$('[data-state="S8a"]')).toBeNull();
  });

  // T20: the Selector field layers Escape like the List filter (§3j.4): with
  // text it clears the text (the picker stays, the old text's probe is
  // aborted); empty, Escape falls through and closes the picker.
  const escField = () => {
    const f = document.querySelector("#selector-picker-field") as HTMLInputElement;
    return act(() => { f.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  };

  it("T20: Escape in the Selector field with text clears it (an IME-composing one does not), keeps the picker, aborts its probe; a second Escape closes", async () => {
    const p = await openFast();
    routes["/my/api/see/rect"] = () => new Promise<Reply>(() => {}) as unknown as Reply;
    await p.type("#old");
    await waitForProbe();
    const first = probeCalls()[0]!;
    expect(first.signal?.aborted).toBe(false);
    const field = p.$<HTMLInputElement>("#selector-picker-field")!;
    // While composing, Escape is the IME's.
    await act(() => { field.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true })); });
    expect(field.value).toBe("#old");
    expect(p.onClose).not.toHaveBeenCalled();
    await escField();
    expect(field.value).toBe("");
    expect(document.querySelector("#selector-picker")).toBeTruthy();
    expect(p.onClose).not.toHaveBeenCalled();
    expect(first.signal?.aborted).toBe(true);
    // Nothing new is probed for the empty field.
    await act(async () => { await new Promise((r) => setTimeout(r, FAST_DEBOUNCE * 3)); });
    expect(probeCalls()).toHaveLength(1);
    await escField();
    expect(p.onClose).toHaveBeenCalledTimes(1);
    expect(p.onAppend).not.toHaveBeenCalled();
  });

  it("T20 (P3): with a locked pick, Escape clears the field first, then closes", async () => {
    const p = await openFast();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.clickAt(1100, 1860);
    const field = p.$<HTMLInputElement>("#selector-picker-field")!;
    expect(field.value).not.toBe("");
    await escField();
    expect(field.value).toBe("");
    expect(p.onClose).not.toHaveBeenCalled();
    await escField();
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it("S7: see calls name their picker and kind (x-see-flight) so the server supersedes too; rank and other pickers' names differ", async () => {
    routes["/my/api/see/rank"] = () => ({ success: true, data: [] });
    routes["/my/api/see/tabs"] = () => ({ success: true, data: { tabs: [], focused: null, focusedUrl: null } });
    const p = await openFast();
    await p.type("#a");
    await waitForProbe();
    const numbered = (c: (typeof calls)[number]) => (c as unknown as { flight?: string }).flight;
    const flight = (c: (typeof calls)[number]) => numbered(c)?.replace(/:\d+$/, "");
    const byUrl = (url: string) => calls.filter((c) => c.url === url).map(flight);
    const scan = byUrl("/my/api/see/pick-capture");
    expect(scan.length).toBeGreaterThan(0);
    const id = scan[0]!.split(":")[0]!;
    expect(id).toMatch(/^[a-z0-9]{6,64}$/);
    expect(scan.every((f) => f === `${id}:scan`)).toBe(true);
    expect(byUrl("/my/api/see/rect")).toEqual([`${id}:rect`]);
    for (const f of byUrl("/my/api/see/tabs")) expect(f).toBe(`${id}:tabs`);
    const numbers = calls.map(numbered).filter(Boolean).map((f) => Number(f!.split(":")[2]));
    expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => a - b));
    // rank batches never supersede one another: no name.
    for (const f of byUrl("/my/api/see/rank")) expect(f).toBeUndefined();
    cleanIt({ withoutJsdom: true });
    calls = [];
    const q = await openFast();
    await q.type("#b");
    await waitForProbe();
    const other = calls.filter((c) => c.url === "/my/api/see/rect").map(flight);
    expect(other).toHaveLength(1);
    expect(other[0]!.startsWith(id + ":")).toBe(false);
  });

  it("StrictMode (dev remount): opening sends exactly ONE live pick-capture and ONE see/tabs, the first run's are aborted, and the live count still lands", async () => {
    await inStrictMode(async () => {
      const p = await openFast();
      const live = (url: string) => calls.filter((c) => c.url === url && !c.signal?.aborted);
      const aborted = (url: string) => calls.filter((c) => c.url === url && c.signal?.aborted);
      expect(live("/my/api/see/pick-capture")).toHaveLength(1);
      expect(live("/my/api/see/tabs")).toHaveLength(1);
      // The mount -> cleanup -> mount run: the first of each was cancelled, not left to finish.
      expect(aborted("/my/api/see/pick-capture")).toHaveLength(1);
      expect(aborted("/my/api/see/tabs")).toHaveLength(1);
      // The capture that landed is the live one: the page is shown, no error.
      expect(document.querySelector("#selector-picker img")).toBeTruthy();
      // The picker is not left marked unmounted.
      routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 2, rects: [] } });
      await p.type("nav a");
      await waitForProbe();
      expect(note()).toContain("2 matches");
      expect(note()).not.toContain("Checking…");
    });
  });

  it("D4: N=0 shows the S6 block from the live count and no box; Add anyway stays footer-only", async () => {
    const p = await openFast();
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 0, rects: [] } });
    await p.type("#nope");
    await waitForProbe();
    expect(p.$('[data-state="S6"]')!.textContent).toContain('No element matches selector "#nope".');
    expect(p.button("Add to message")!.disabled).toBe(true);
    expect(p.button("Add anyway")).toBeTruthy();
    await remeasure();
    expect(boxes()).toHaveLength(0);
  });

  it("D2: no count for @ref, empty, invalid (Add and Copy blocked) or a picked selector", async () => {
    const p = await openFast();
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 1, rects: [] } });
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.type("@e12");
    await waitPastProbe();
    await p.type("");
    await waitPastProbe();
    await p.type("-x");
    expect(p.button("Add to message")!.disabled).toBe(true);
    expect(p.button("Copy command")!.disabled).toBe(true);
    await waitPastProbe();
    expect(probeCalls()).toHaveLength(0);
    // A pick fills the field with its selector; matchCount is already shown, no probe call.
    await p.clickAt(1100, 1860);
    await waitPastProbe();
    expect(probeCalls()).toHaveLength(0);
    expect(boxes()).toHaveLength(0);
  });

  it("D3: Add still re-checks when the text changed; it reuses a current live count", async () => {
    const p = await openFast();
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 1, rects: [] } });
    routes["/my/api/see/count"] = () => ({ success: true, data: { count: 1 } });
    await p.type("#one");
    await waitForProbe();
    expect(probeCalls()).toHaveLength(1);
    // Current live count: Add reuses it (no authoritative count request either).
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(countCalls()).toHaveLength(0);
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock("use-code-cli see '#one'"), "selector");

    // Changed text: Add runs its own authoritative check on the count route.
    cleanIt({ withoutJsdom: true });
    calls = [];
    const q = await openFast();
    await q.type("#one");
    await waitForProbe();
    expect(countCalls()).toHaveLength(0);
    await q.type("#two");
    await act(async () => { q.button("Add to message")!.click(); });
    await settle();
    expect(countCalls()).toHaveLength(1);
    expect(countCalls().at(-1)!.body).toEqual({ selector: "#two" });
  });

  it("D4: a server error while typing shows nothing new; the error appears on Add", async () => {
    const p = await openFast();
    routes["/my/api/see/rect"] = () => ({ success: false, error: "Server exploded", code: "server" });
    routes["/my/api/see/count"] = () => ({ success: false, error: "Server exploded", code: "server" });
    await p.type("#boom");
    await waitForProbe();
    expect(note()).not.toContain("Server exploded");
    expect(p.$('[data-state="S6"]')).toBeNull();
    expect(p.$('[data-state="S5"]')).toBeNull();
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(note()).toContain("Server exploded");
  });

  it("§3a.2 D1: one equal dashed box per on-image match, in DOM order; Clear, a field edit and a hover drop them", async () => {
    const p = await openFast();
    // The last match lies above the captured viewport: it counts, but draws nothing.
    const rects = [onStill, { x: 1060, y: 1752, w: 164, h: 32 }, { x: 500, y: 1300, w: 40, h: 20 }, { x: 0, y: 20, w: 100, h: 40 }];
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 4, rects } });
    const probe = async () => {
      const before = probeCalls().length;
      await p.type("nav a");
      await waitForProbe(before + 1);
      await remeasure();
    };
    await probe();
    const drawn = boxes();
    expect(drawn.map((b) => [b.style.left, b.style.top, b.style.width, b.style.height])).toEqual([
      ["1060px", "652px", "164px", "32px"],
      ["1060px", "552px", "164px", "32px"],
      ["500px", "100px", "40px", "20px"],
    ]);
    // Identical treatment (no rank), decoration only, no tag, no locked box.
    expect(new Set(drawn.map((b) => b.className)).size).toBe(1);
    expect(drawn.map((b) => b.getAttribute("aria-hidden"))).toEqual(["true", "true", "true"]);
    expect(p.$("[data-picker-tag]")).toBeNull();
    expect(p.$('[data-picker-box="locked"]')).toBeNull();
    expect(note()).toContain("4 matches");
    expect(p.$("[data-cap-more]")).toBeNull(); // off-image is not "more"
    await act(() => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await settle();
    expect(boxes()).toHaveLength(0);
    await probe();
    expect(boxes()).toHaveLength(3);
    await p.type("#other");
    expect(boxes()).toHaveLength(0); // cleared on the keystroke, before the next answer
    await probe();
    expect(boxes()).toHaveLength(3);
    await p.hoverAt(1100, 1860);
    expect(p.$('[data-picker-box="hover"]')).toBeTruthy();
    expect(boxes()).toHaveLength(0);
  });

  it("§3a.2 D4: the note appends '+N more' only when the cap hid matches; a >>> path is counted too", async () => {
    const p = await openFast();
    const rects = Array.from({ length: ADVISORY_BOX_CAP }, (_, n) => ({ x: 0, y: 1200 + n, w: 10, h: 10 }));
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 57, rects } });
    await p.type("div");
    await waitForProbe();
    await remeasure();
    expect(note()).toContain("57 matches");
    expect(p.$("[data-cap-more]")!.textContent.trim()).toBe("+7 more");
    // The cap bounds the draw: 50 boxes, not 57.
    expect(boxes()).toHaveLength(ADVISORY_BOX_CAP);
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 1, rects: [onStill] } });
    await p.type("#host >>> #inner-btn");
    await waitForProbe(2);
    await remeasure();
    expect(probeCalls().at(-1)!.body).toEqual({ selector: "#host >>> #inner-btn" });
    expect(note()).toContain("1 match");
    expect(p.$("[data-cap-more]")).toBeNull();
    expect(boxes()).toHaveLength(1);
  });

});

describe("S8a browser unreachable (P2)", () => {
  beforeEach(() => {
    routes["/my/api/see/pick-capture"] = () => ({ success: false, code: "unreachable", error: "Screenshot failed: connect ECONNREFUSED 127.0.0.1:9222 Run `use-cdp-cli connect` (or install use-cdp-cli) and retry." });
  });

  it("shows the verbatim detail, focuses the field, disables Capture, sends no count, keeps type + Add to message; Retry captures afresh", async () => {
    const p = await open({ liveCountDebounceMs: 20 });
    const box = p.$('[data-error-state="S8a"]')!;
    expect(box.textContent).toContain("Can't reach the browser.");
    expect(box.textContent).toContain("ECONNREFUSED 127.0.0.1:9222");
    expect(box.textContent).toContain("Tried use-cdp-cli connect. Open Chrome (click Allow if it asks), then retry.");
    expect(document.activeElement).toBe(p.$("#selector-picker-field"));
    expect(p.$("[data-picker-region]")).toBeNull();
    await p.type('[data-testid="send"]');
    await settle(); // past the live-count window
    expect(calls.some((c) => c.url === "/my/api/see/rect")).toBe(false);
    expect(p.$('[data-kind-badge="css"]')!.textContent).toContain("(not checked: browser unreachable)");
    expect(p.button("Capture ▶")!.disabled).toBe(true);
    expect(p.button("Capture page")!.disabled).toBe(true);
    expect(p.button("Rescan")!.disabled).toBe(true);
    await act(async () => { p.button("Add to message")!.click(); });
    expect(calls.some((c) => c.url === "/my/api/see/count")).toBe(false);
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock(`use-code-cli see '[data-testid="send"]'`, { tail: ` (not checked, browser unreachable)` }), "selector");
    routes["/my/api/see/pick-capture"] = () => pickCapture();
    await act(() => { p.button("Retry")!.click(); });
    await settle();
    expect(p.$('[data-error-state="S8a"]')).toBeNull();
    expect(p.$("[data-picker-region]")).toBeTruthy();
  });

});

describe("S11: a scan of a background tab shows a gentle 'tab isn't in front' note", () => {
  const hiddenScan = (): Reply => {
    const r = pickCapture() as { success: true; data: { capture: Record<string, unknown> } };
    return { ...r, data: { ...r.data, capture: { ...r.data.capture, hidden: true } } } as Reply;
  };

  it("shows the note (not an error) when the scan's page was hidden; a visible rescan clears it", async () => {
    routes["/my/api/see/pick-capture"] = hiddenScan;
    const p = await open();
    const note = () => p.$("[data-tab-not-in-front]");
    expect(note()).toBeTruthy();
    expect(note()!.getAttribute("role")).toBe("note");
    expect(note()!.textContent).toBe("This tab isn't in front in your browser. Bring it forward before capturing: a background tab may not be drawn, and the capture can time out.");
    // A note, not an error: no error box, the capture is usable.
    expect(p.$("[data-error-state]")).toBeNull();
    expect(p.$("[data-picker-region]")).toBeTruthy();
    expect(p.button("Rescan")!.disabled).toBe(false);
    routes["/my/api/see/pick-capture"] = () => pickCapture();
    await act(() => { p.button("Rescan")!.click(); });
    await settle();
    expect(note()).toBeNull();
  });

});

describe("S10: a scan that times out (S8f), not 'Can't reach the browser.'", () => {
  beforeEach(() => {
    routes["/my/api/see/pick-capture"] = () => ({ success: false, code: "timeout", error: "Operation timeout after 10000ms" });
  });

  it("shows the timeout box at once with Retry; the browser is not marked down (Rescan, Capture and live checks stay on)", async () => {
    const p = await open();
    const box = p.$('[data-error-state="S8f"]')!;
    expect(box.textContent).toContain("The browser didn't respond in time.");
    expect(box.textContent).toContain("Operation timeout after 10000ms");
    expect(box.textContent).toContain("Try again (Retry or Rescan).");
    expect(box.textContent).not.toContain("Can't reach the browser.");
    expect(p.$('[data-error-state="S8a"]')).toBeNull();
    expect(p.button("Rescan")!.disabled).toBe(false);
    // Not "browser unreachable": a typed selector is still checked when added.
    await p.type("#a");
    expect(p.$('[data-kind-badge="css"]')!.textContent).not.toContain("browser unreachable");
    // One scan request: the client never retries a timeout by itself.
    expect(calls.filter((c) => c.url === "/my/api/see/pick-capture")).toHaveLength(1);
    // A timeout can come with a daemon restart that renumbers tabs: the list is re-read.
    const tabsBefore = calls.filter((c) => c.url === "/my/api/see/tabs").length;
    routes["/my/api/see/pick-capture"] = () => ({ success: false, code: "timeout", error: "x timed out after 28s \u2014 daemon is recovering, retry the command" });
    await act(() => { p.button("Retry")!.click(); });
    await settle();
    expect(calls.filter((c) => c.url === "/my/api/see/tabs").length).toBe(tabsBefore + 1);
    expect(p.$('[data-error-state="S8f"]')).toBeTruthy();
    routes["/my/api/see/pick-capture"] = () => pickCapture();
    await act(() => { p.button("Retry")!.click(); });
    await settle();
    expect(p.$('[data-error-state="S8f"]')).toBeNull();
    expect(p.$("[data-picker-region]")).toBeTruthy();
  });
});

describe("Capture results and errors", () => {
  const capture = (data: Reply) => ({ success: true, data: { path: "/u/see-2.png", url: "/my/api/upload-list/see-2.png", marker: "[image: /u/see-2.png]", ...data } });

  it("S7 MATCH → Add to message appends the marker, then the see --file line; the JPEG caption only after a JPEG retry", async () => {
    const p = await open();
    routes["/my/api/see/capture"] = () => capture({ mode: "element", selector: "#a", rect: { x: 0, y: 0, width: 320, height: 44 }, dpr: 2, pixels: { width: 640, height: 88 } });
    await p.type("#a");
    await act(async () => { p.button("Capture ▶")!.click(); });
    await settle();
    expect(calls.at(-1)).toEqual({ url: "/my/api/see/capture", body: { selector: "#a" } });
    expect(p.$('[data-state="S7"]')!.textContent).toContain("✓ MATCH");
    expect(p.$('[data-state="S7"]')!.textContent).toContain("expected 640×88 px, got 640×88 px");
    expect(p.$("[data-picker-jpeg]")).toBeNull(); // PNG: today's caption only
    await act(async () => { p.button("Add to message")!.click(); });
    expect(p.onAppend).toHaveBeenCalledWith("Element capture (from the selector picker):\n- Screenshot: [image: /u/see-2.png]\n- Reading the image: if you cannot see images, run: use-code-cli see --file '/u/see-2.png'", "image");
    await act(() => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await settle();
    routes["/my/api/see/capture"] = () => capture({ mode: "element", selector: "#a", rect: { x: 0, y: 0, width: 320, height: 44 }, dpr: 2, pixels: { width: 640, height: 88 }, jpegQuality: 80 });
    await p.type("#a");
    await act(async () => { p.button("Capture ▶")!.click(); });
    await settle();
    expect(p.$('[data-state="S7"] [data-picker-jpeg]')!.textContent).toBe("Saved as JPEG (quality 80) to fit the size limit; fine text may look softer.");
  });

  it("S7c page and full captures: no size check, and the exact block with the capture's own page URL and source", async () => {
    const p = await open();
    const marker = "- Screenshot: [image: /u/see-2.png]";
    type Row = { button: string; body: object; data: Reply; caption: string | null; lines: string[] };
    const rows: Record<string, Row> = {
      "page with a URL": { button: "Capture page", body: {}, data: { mode: "page", pageUrl: "https://example.com/app?tab=1" }, caption: null, lines: ["Page capture (from the selector picker):", marker, "- Page: https://example.com/app?tab=1"] },
      "page without a URL never invents one": { button: "Capture page", body: {}, data: { mode: "page" }, caption: null, lines: ["Page capture (from the selector picker):", marker] },
      "full, retried as JPEG, with a source folder": {
        button: "Capture full",
        body: { full: true },
        data: { mode: "full", pageUrl: "http://localhost:3000/my/tunnel", source: "/repo/src/web/my/tunnel/", jpegQuality: 80 },
        caption: "Saved as JPEG (quality 80) to fit the size limit; fine text may look softer.",
        lines: ["Full-page capture (from the selector picker):", marker, "- Page: http://localhost:3000/my/tunnel", "- Source: /repo/src/web/my/tunnel/"],
      },
    };
    for (const [name, row] of Object.entries(rows)) {
      await named(name, async () => {
        routes["/my/api/see/capture"] = () => capture(row.data);
        await act(async () => { p.button(row.button)!.click(); });
        await settle();
        expect(calls.at(-1)).toEqual({ url: "/my/api/see/capture", body: row.body });
        expect(p.$('[data-state="S7c"]')!.textContent).toContain("no size check");
        expect(p.$('[data-state="S7c"] [data-picker-jpeg]')?.textContent ?? null).toBe(row.caption);
        await act(async () => { p.button("Add to message")!.click(); });
        expect(p.onAppend.mock.calls.at(-1)).toEqual([row.lines.join("\n"), "image"]);
        // Clear drops the result, so the next case starts without one.
        await act(() => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
        await settle();
        expect(p.$('[data-state="S7c"]')).toBeNull();
      });
    }
  });

  it("S7m MISMATCH is void: no Add, no JPEG caption, no Edit; Add command instead appends the line", async () => {
    const p = await open();
    routes["/my/api/see/capture"] = () => capture({ mode: "element", selector: "#a", rect: { x: 0, y: 0, width: 320, height: 44 }, dpr: 2, pixels: { width: 640, height: 96 }, jpegQuality: 80 });
    routes["/my/api/see/count"] = () => ({ success: true, data: { count: 1 } });
    await p.type("#a");
    await act(async () => { p.button("Capture ▶")!.click(); });
    await settle();
    expect(p.$('[data-state="S7m"]')!.textContent).toContain("This capture is void.");
    expect(p.$("[data-picker-alert]")!.textContent).toBe("Mismatch, capture void.");
    expect(p.button("Add to message")!.disabled).toBe(true);
    expect(p.$("[data-picker-jpeg]")).toBeNull();
    expect(p.$("[data-picker-edit-image]")).toBeNull();
    expect(p.$("[data-picker-edit-again]")).toBeNull();
    await act(() => { p.button("Add command instead")!.click(); });
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock("use-code-cli see '#a'"), "selector");
  });

  it("maps zero-size and hidden to S8e / S8b, verbatim, without connect advice", async () => {
    const p = await open();
    routes["/my/api/see/capture"] = () => ({ success: false, code: "zero-size", error: 'Cannot capture "#z": has zero width or height; nothing to capture' });
    await p.type("#z");
    await act(async () => { p.button("Capture ▶")!.click(); });
    await settle();
    const e = p.$('[data-error-state="S8e"]')!;
    expect(e.textContent).toContain("Try ↑ Parent.");
    expect(e.textContent).toContain("has zero width or height; nothing to capture");
    routes["/my/api/see/capture"] = () => ({ success: false, code: "not-rendered", error: "not rendered (display:none, visibility:hidden or a hidden ancestor)" });
    await act(async () => { p.button("Capture ▶")!.click(); });
    await settle();
    expect(p.$('[data-error-state="S8b"]')!.textContent).not.toContain("connect --auto");
  });
});

describe("modal mechanics", () => {
  it("Esc always closes, even with a locked pick (P3), and appends nothing", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.clickAt(1100, 1860);
    await act(() => { document.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true })); });
    expect(p.onClose).toHaveBeenCalledTimes(1);
    expect(p.onAppend).not.toHaveBeenCalled();
  });

  it("✕ and the backdrop close", async () => {
    const p = await open();
    await act(() => { (p.$('#selector-picker button[aria-label="Close"]') as HTMLButtonElement).click(); });
    await act(() => { p.$("[data-picker-backdrop]")!.dispatchEvent(new (win().MouseEvent)("mousedown", { bubbles: true })); });
    expect(p.onClose).toHaveBeenCalledTimes(2);
  });

  it("Tab order: header source tabs, field, Paste, Rescan, screenshot, Parent, Child, actions, ✕ last; body scroll locked", async () => {
    await open();
    const order = Array.from(document.querySelectorAll<HTMLElement>("#selector-picker button:not([disabled]), #selector-picker input, #selector-picker [tabindex='0']")).map(
      (el) => el.id || el.getAttribute("aria-label") || el.textContent?.trim(),
    );
    // The source tablist lives in the header, so it precedes the body (roving
    // tabIndex: only the selected tab is a Tab stop, all three are buttons here).
    expect(order.slice(0, 5)).toEqual(["selector-picker-tab-page", "selector-picker-tab-list", "selector-picker-tab-desktop", "selector-picker-field", "Paste"]);
    expect(order.at(-1)).toBe("Close");
    const shot = order.indexOf("Page screenshot. Use the arrow keys to change element, Enter to pick, use the Element list, or type a selector.");
    expect(shot).toBeGreaterThan(order.indexOf("Rescan"));
    expect(order.indexOf("Capture page")).toBeGreaterThan(shot);
    expect(document.body.style.overflow).toBe("hidden");
  });

  it("touch: a quick tap picks, a drag past the slop does not; hold 300ms aims 40px above the finger and lift picks there", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    const fire = (type: string, x: number, y: number) =>
      act(() => { p.region().dispatchEvent(new (win().PointerEvent)(type, { clientX: x, clientY: y - 1200, pointerType: "touch", pointerId: 7, bubbles: true })); });
    await fire("pointerdown", 1100, 1860);
    await fire("pointermove", 1100, 1900); // 40px: a pan, not a pick
    await fire("pointerup", 1100, 1900);
    await settle();
    expect(calls.some((c) => c.url === "/my/api/see/pick")).toBe(false);
    await fire("pointerdown", 1100, 1860);
    await fire("pointerup", 1102, 1861);
    await settle();
    expect(calls.at(-1)!.url).toBe("/my/api/see/pick");
    await act(() => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await settle();
    // Finger at client (1100, 700) → aim at client y 660 → doc (1100, 1860), the Send label.
    await fire("pointerdown", 1100, 1900);
    await act(async () => { await new Promise((r) => setTimeout(r, 340)); });
    expect(p.$<HTMLElement>("[data-picker-box]")!.style.width).toBe("164px");
    await fire("pointerup", 1100, 1900);
    await settle();
    expect(calls.at(-1)!.body).toEqual({ i: idx('[data-testid="send"] > span'), x: 1100, y: 1860 });
  });

});

describe("ChatInput 🎯 entry point", () => {
  const renderChat = (props: Partial<React.ComponentProps<typeof ChatInput>> = {}) => {
    const chatRef = React.createRef<HTMLTextAreaElement>();
    const { container } = render(
      <ChatInput sessionId="s1" chatOpen chatRef={chatRef} sending={false} uploadedImage={null} onImageChange={() => {}} onSend={() => {}} {...props} />,
    );
    return { container, chatRef, pick: () => container.querySelector("#chat-pick") as HTMLButtonElement | null };
  };

  it("is disabled while sending and not rendered when the chat is closed", async () => {
    const sending = renderChat({ sending: true });
    await act();
    expect(sending.pick()!.disabled).toBe(true);
    cleanIt({ withoutJsdom: true });
    const closed = renderChat({ chatOpen: false });
    await act();
    expect(closed.pick()).toBeNull();
  });

  it("names itself a dialog opener; opens the overlay; Esc closes it and returns focus to 🎯 without touching the text", async () => {
    const { pick, chatRef } = renderChat();
    await act();
    expect(pick()!.getAttribute("aria-label")).toBe("Pick an element from the browser");
    expect([pick()!.getAttribute("aria-haspopup"), pick()!.getAttribute("aria-expanded")]).toEqual(["dialog", "false"]);
    chatRef.current!.value = "draft";
    await act(() => { pick()!.click(); });
    await settle();
    expect(document.querySelector("#selector-picker")).toBeTruthy();
    expect(pick()!.getAttribute("aria-expanded")).toBe("true");
    await act(() => { document.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true })); });
    expect(document.querySelector("#selector-picker")).toBeNull();
    expect(document.activeElement).toBe(pick());
    expect(chatRef.current!.value).toBe("draft");
  });

  it("Add to message appends one line at the end, grows the box, focuses the caret at the end, announces", async () => {
    const { pick, chatRef, container } = renderChat();
    await act();
    const ta = chatRef.current!;
    ta.value = "Check the send button legibility:";
    ta.setSelectionRange(0, 5); // a selection is never replaced
    await act(() => { pick()!.click(); });
    await settle();
    const input = document.querySelector("#selector-picker-field") as HTMLInputElement;
    await act(() => {
      input.value = "@e12";
      input.dispatchEvent(new (input.ownerDocument.defaultView as any).Event("input", { bubbles: true }));
    }, 10);
    const add = Array.from(document.querySelectorAll("#selector-picker button")).find((b) => b.textContent === "Add to message") as HTMLButtonElement;
    await act(async () => { add.click(); });
    await settle();
    expect(ta.value).toBe("Check the send button legibility:\n" + pickBlock("use-code-cli see '@e12'", { tail: " (content only, no size check)" }));
    expect(ta.style.height).not.toBe("");
    expect(document.activeElement).toBe(ta);
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([ta.value.length, ta.value.length]);
    expect(document.querySelector("#selector-picker")).toBeNull();
    // Announced: the node is in a polite live region whether or not the
    // error row is on screen (here it is not).
    const live = container.querySelector("#chat-pick-live")!;
    expect(live.textContent).toBe("Selector added to the message.");
    expect(container.querySelector("#chat-status")).toBeNull();
    expect(live.closest("[aria-live='polite']")).toBe(live);
    expect(live.getAttribute("role")).toBe("status");
    expect(live.getAttribute("aria-atomic")).toBe("true");
    // Exactly one announcement node, never duplicated.
    expect(container.querySelectorAll("#chat-pick-live").length).toBe(1);
    expect(container.querySelectorAll("[role='status'], [aria-live]").length).toBe(1);
  });

});

// ---- Element list (§3c, OQ-13) ----------------------------------------------
describe("Element list (§3c)", () => {
  // Page capture scrolled to y=1200 with a 1280×800 viewport: in view = y 1200..2000.
  const LIST: any[] = [
    [0, 0, 0, 1280, 3000, -1, "body", "body", "", 0],
    [1, 0, 1200, 1280, 56, 0, "header", "banner", "", 0],
    [2, 20, 1210, 80, 20, 1, "a", "link", "Sessions", 1],
    [3, 0, 1260, 1280, 600, 0, "main", "main", "", 0],
    [4, 20, 1270, 640, 32, 3, "h1", "heading", "Chat", 0],
    [5, 340, 1320, 320, 44, 3, "button", "button", "Send", 1],
    [6, 20, 1320, 300, 44, 3, "div", "div", "plain", 0],
    [7, 0, 2500, 1280, 120, 0, "footer", "contentinfo", "", 0],
    [8, 20, 2520, 64, 20, 7, "button", "button", "Load more", 2],
  ];
  const listCapture = (mode: "page" | "full" = "page", rows: any[] = LIST, scrollAfter = { x: 0, y: 1200 }): Reply => {
    const base = pickCapture(scrollAfter) as any;
    return { success: true, data: { ...base.data, capture: { ...base.data.capture, mode, doc: { w: 1280, h: 3000 } }, nodes: rows } };
  };
  const listPick = (b: any, extra: Reply = {}): Reply => {
    const [, x, y, w, h] = LIST[b.i];
    return { success: true, data: { i: b.i, selector: `#r${b.i}`, kind: "id", matchCount: 1, tag: LIST[b.i][6], rect: { x, y, w, h }, verified: true, adjusted: false, ...extra } };
  };
  const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

  const listRoutes = () => {
    routes["/my/api/see/pick-capture"] = (b) => listCapture(b.mode);
    routes["/my/api/see/rank"] = (b) => ({ success: true, data: { rows: b.is.map((i: number) => (i === 6 ? { i, miss: true } : { i, tag: LIST[i][6], selector: `#r${i}`, kind: "id", matchCount: 1 })) } });
    routes["/my/api/see/pick"] = (b) => listPick(b);
  };
  beforeEach(listRoutes);

  async function openList(mode: "page" | "full" = "page") {
    const p = await open();
    if (mode === "full") {
      await act(async () => { p.$<HTMLButtonElement>('[aria-label="Scan full page to pick below the fold"]')!.click(); });
      await settle();
    }
    await act(async () => { p.$<HTMLButtonElement>("#selector-picker-tab-list")!.click(); });
    await settle();
    const list = () => p.$("[role=listbox]")!;
    const key = async (k: string) => {
      await act(() => { list().dispatchEvent(new (win().KeyboardEvent)("keydown", { key: k, bubbles: true })); });
      await settle();
    };
    const options = () => Array.from(document.querySelectorAll("[role=option]")) as HTMLElement[];
    const activeLabel = () => document.getElementById(list().getAttribute("aria-activedescendant")!)!.getAttribute("aria-label");
    return { ...p, list, key, options, activeLabel };
  }

  it("L1: switching focuses the listbox; in-view interesting rows, group rows, notice, live count", async () => {
    const p = await openList();
    expect(document.activeElement).toBe(p.list());
    expect(p.list().getAttribute("aria-label")).toBe("Elements on the page");
    expect(p.$("[data-picker-frame]")!.className).toContain("hidden");
    expect(p.$("[data-list-note]")!.textContent).toContain("Showing elements in the visible part of the page.");
    expect(p.$("[data-list-note] button")!.textContent).toBe("Scan full page");
    expect(p.options().map((o) => o.getAttribute("aria-label"))).toEqual([
      "banner, (no name), group",
      "link, Sessions",
      "main, (no name), group",
      "heading 1, Chat, group",
      "button, Send",
    ]);
    expect(p.options().map((o) => [o.getAttribute("aria-posinset"), o.getAttribute("aria-setsize")])).toEqual([["1", "5"], ["2", "5"], ["3", "5"], ["4", "5"], ["5", "5"]]);
    expect(p.live()).toBe("5 elements listed.");
    expect(p.activeLabel()).toBe("banner, (no name), group");
  });

  it("Q-b: one batch /rank for the visible rows, naming the captured tab; known selectors replace tag · W×H", async () => {
    const scan = routes["/my/api/see/pick-capture"]!;
    routes["/my/api/see/pick-capture"] = (b) => {
      const r = scan(b);
      return { ...r, data: { ...(r.data as object), tab: 5, tabTitle: "Addons" } };
    };
    const p = await openList();
    const right = () => p.options().map((o) => o.querySelector("[data-list-right]")!.textContent);
    await wait(200);
    expect(calls.filter((c) => c.url === "/my/api/see/rank").map((c) => c.body)).toEqual([{ is: [1, 2, 3, 4, 5], tab: { index: 5, titleFragment: "Addons" } }]);
    expect(right()).toEqual(["#r1", "#r2", "#r3", "#r4", "#r5"]);
  });

  it("S3e: a Rescan aborts the /rank batch still in flight; its rows are not applied", async () => {
    let release: (r: Reply) => void = () => {};
    routes["/my/api/see/rank"] = () => new Promise<Reply>((r) => (release = r)) as unknown as Reply;
    const p = await openList();
    await wait(200);
    const ranks = () => calls.filter((c) => c.url === "/my/api/see/rank");
    expect(ranks()).toHaveLength(1);
    expect(ranks()[0]!.signal?.aborted).toBe(false);
    routes["/my/api/see/rank"] = () => new Promise<Reply>(() => {}) as unknown as Reply;
    await act(async () => { p.button("Rescan")!.click(); });
    expect(ranks()[0]!.signal?.aborted).toBe(true);
    await act(async () => { release({ success: true, data: { rows: [{ i: 1, tag: "div", selector: "#stale", kind: "id", matchCount: 1 }] } }); });
    await settle();
    expect(document.body.textContent).not.toContain("#stale");
  });

  it("keyboard: ↓/End/Home move aria-activedescendant, type-ahead jumps, Enter picks verify-only with the row centre", async () => {
    const p = await openList();
    await p.key("ArrowDown");
    expect(p.activeLabel()).toBe("link, Sessions");
    await p.key("End");
    expect(p.activeLabel()).toBe("button, Send");
    await p.key("Home");
    expect(p.activeLabel()).toBe("banner, (no name), group");
    await p.key("c");
    expect(p.activeLabel()).toBe("heading 1, Chat, group");
    await p.key("ArrowDown");
    await p.key("Enter");
    expect(calls.filter((c) => c.url === "/my/api/see/pick").at(-1)!.body).toEqual({ i: 5, keep: true, x: 500, y: 1342 });
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe("#r5");
    expect(p.$("[data-state=V3]")!.textContent).toContain("#r5");
    expect(p.$("[data-unverified]")).toBeNull();
    const row = p.$('[data-list-row="5"]')!;
    expect([row.getAttribute("aria-selected"), row.textContent!.includes("✓")]).toEqual(["true", true]);
    expect(p.live()).toBe("Picked #r5, measurable, 1 match.");
  });

  it("verify-only: an unverified row stays the chosen one and says why, no V3a; a full capture lists two groups", async () => {
    await inTurn({
      "covered in-view row: another element is on top": async () => {
        routes["/my/api/see/pick"] = (b) => listPick(b, { verified: false });
        const p = await openList();
        await act(async () => { p.$<HTMLElement>('[data-list-row="5"]')!.click(); });
        await settle();
        expect(p.$("[data-unverified]")!.textContent).toBe("Not verified (another element is on top)");
        expect(p.$("[data-adjusted]")).toBeNull();
        expect(p.$("[data-state=V3]")).toBeTruthy();
        expect(p.live()).toBe("Picked #r5, measurable, 1 match, not verified.");
      },
      "off-view row of a full capture: no point sent, outside the visible area": async () => {
        // The API probes only with a point, so an off-view row is never verified.
        routes["/my/api/see/pick"] = (b) => listPick(b, { verified: b.x !== undefined });
        const p = await openList("full");
        const groups = Array.from(document.querySelectorAll("[role=listbox] [role=group]")).map((g) => g.getAttribute("aria-label"));
        expect(groups).toEqual(["In view when captured", "Rest of the page"]);
        expect(p.$("[data-list-note]")).toBeNull();
        expect(p.options().map((o) => o.getAttribute("aria-label")).slice(-2)).toEqual(["contentinfo, (no name), below the visible part, group", "button, Load more, below the visible part"]);
        await act(async () => { p.$<HTMLElement>('[data-list-row="8"]')!.click(); });
        await settle();
        expect(calls.filter((c) => c.url === "/my/api/see/pick").at(-1)!.body).toEqual({ i: 8, keep: true });
        expect(p.$("[data-unverified]")!.textContent).toBe("Not verified (outside the visible area)");
      },
    }, listRoutes);
  });

  it("a visible-part scan that holds the whole page: the list does not offer a full scan", async () => {
    const fits = (rows: any[]) => () => {
      const base = listCapture("page", rows) as any;
      return { ...base, data: { ...base.data, scrollAfter: { x: 0, y: 0 }, capture: { ...base.data.capture, scroll: { x: 0, y: 0 }, doc: base.data.capture.viewport } } };
    };
    const inView = LIST.map(([i, x, y, ...rest]: any) => [i, x, Math.max(0, y - 1200), ...rest]);
    await inTurn({
      "with rows": async () => {
        routes["/my/api/see/pick-capture"] = fits(inView);
        const p = await openList();
        expect(p.options().length).toBeGreaterThan(0);
        expect([p.$("[data-list-note]"), p.$('[aria-label="Scan full page to pick below the fold"]')]).toEqual([null, null]);
      },
      "more rows than the list shows": async () => {
        const link = inView.find((n: any[]) => n[6] === "a")!;
        routes["/my/api/see/pick-capture"] = fits([inView[0], ...Array.from({ length: 2001 }, (_, k) => [k + 1, ...link.slice(1, 5), 0, ...link.slice(6)])]);
        const p = await openList();
        expect(p.$("[data-list-note]")!.textContent).toStartWith("Showing the first ");
        expect(p.$("[data-list-note] button")).toBeNull();
      },
      "without rows": async () => {
        routes["/my/api/see/pick-capture"] = fits([inView[0]]);
        const p = await openList();
        const empty = "No buttons, links, fields, headings or landmarks on this page.";
        expect(p.$("[data-list-empty] span")!.textContent).toBe(empty);
        expect(Array.from(p.$("[data-list-empty]")!.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Show all elements"]);
        expect(p.live()).toBe(empty);
      },
    }, listRoutes);
  });

  it("L4: no interesting rows in view → the empty state with Show all elements and Scan full page", async () => {
    routes["/my/api/see/pick-capture"] = (b) => listCapture(b.mode, [LIST[0], LIST[6], LIST[7], LIST[8]]);
    const p = await openList();
    expect(p.$("[data-list-empty]")!.textContent).toContain("No buttons, links, fields, headings or landmarks in the visible part of the page.");
    expect(Array.from(p.$("[data-list-empty]")!.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Show all elements", "Scan full page"]);
    expect(p.live()).toBe("No buttons, links, fields, headings or landmarks in the visible part of the page.");
    await act(async () => { (p.$("[data-list-empty] button") as HTMLButtonElement).click(); });
    await settle();
    expect(p.options().map((o) => o.dataset.listRow)).toEqual(["0", "6"]);
  });

  it("shared pick: a screenshot pick is the selected row when switching to the list", async () => {
    routes["/my/api/see/pick"] = (b) => listPick({ i: b.i ?? 5 });
    const p = await open();
    await p.clickAt(500, 1342);
    await act(async () => { p.$<HTMLButtonElement>("#selector-picker-tab-list")!.click(); });
    await settle();
    const list = p.$("[role=listbox]")!;
    expect(list.getAttribute("aria-activedescendant")).toBe("selector-picker-opt-5");
    expect(p.$('[data-list-row="5"]')!.getAttribute("aria-selected")).toBe("true");
  });

  it("V4 in the list: the note shows but rows stay pickable; Rescan clears it; a miss only shows the note", async () => {
    routes["/my/api/see/pick-capture"] = (b) => listCapture(b.mode, LIST, { x: 0, y: 900 });
    routes["/my/api/see/pick"] = (b) => listPick(b);
    const p = await openList();
    expect(p.$("[data-picker-list-panel] [data-state=V4]")).toBeTruthy();
    await p.key("Enter");
    // The row was picked on the old capture.
    expect(calls.some((c) => c.url === "/my/api/see/pick")).toBe(true);

    routes["/my/api/see/pick-capture"] = (b) => listCapture(b.mode);
    routes["/my/api/see/pick"] = () => ({ success: false, code: "miss", error: "gone" });
    await act(async () => { p.button("Rescan")!.click(); });
    await settle();
    expect(p.$("[data-picker-list-panel] [data-state=V4]")).toBeNull();
    await p.key("Enter");
    expect(p.$("[data-picker-list-panel] [data-state=V4]")).toBeTruthy();
    expect(p.live()).toBe("The page may have changed. Rescan for a fresh capture.");
    // The list is not disabled by the note.
    expect(p.list().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("cap: 2,000 rows after the filter, cap notice announced; virtualised, End renders the last row", async () => {
    const many = [LIST[0], ...Array.from({ length: 2100 }, (_, k) => [k + 1, 0, 1200 + (k % 700), 100, 1, 0, "button", "button", `B${k}`, 0])];
    routes["/my/api/see/pick-capture"] = (b) => listCapture(b.mode, many);
    const p = await openList();
    const notice = "Showing the first 2,000 of 2,100 matching elements. Type a selector, or pick on the page, to reach the rest.";
    expect(p.$("[data-list-note]")!.textContent).toContain(notice);
    expect(p.live()).toBe(notice);
    expect(p.options().length).toBeLessThan(40);
    expect(p.options()[0]!.getAttribute("aria-setsize")).toBe("2000");
    await p.key("End");
    expect(p.activeLabel()).toBe("button, B1999");
    expect(p.$('[data-list-row="2000"]')!.getAttribute("aria-posinset")).toBe("2000");
    await wait(200);
    expect(calls.filter((c) => c.url === "/my/api/see/rank").every((c) => c.body.is.length <= 200)).toBe(true);
  });

  describe("preview pane (§3d)", () => {
    const pane = () => document.querySelector("[data-list-preview]") as HTMLElement;
    const loadImg = async () => {
      const img = document.querySelector("[data-preview-img]")!;
      await act(() => { img.dispatchEvent(new (win().Event)("load")); });
      await settle();
    };

    it("StrictMode (dev double-invoke): the active row is previewed on open, not reset away", async () => {
      await inStrictMode(async () => {
        await openList();
        expect(pane().dataset.previewState).toBe("loading");
        await loadImg();
        expect(pane().dataset.previewState).toBe("crop");
      });
    });

    it("decorative: aria-hidden, nothing focusable, no new live region; shows the active row's crop after load", async () => {
      const p = await openList();
      expect(pane().getAttribute("aria-hidden")).toBe("true");
      expect(pane().querySelectorAll("button, [tabindex], [role]").length).toBe(0);
      expect(document.querySelectorAll("#selector-picker [role=status], #selector-picker [aria-live]").length).toBe(1);
      expect(pane().className).toContain("w-[264px]");
      // the listbox has focus, so the active row (banner) is previewed; skeleton until the image loads
      expect(pane().dataset.previewState).toBe("loading");
      expect(pane().querySelector("[data-preview-skeleton]")).toBeTruthy();
      await loadImg();
      expect(pane().dataset.previewState).toBe("crop");
      const img = pane().querySelector("[data-preview-img]") as HTMLImageElement;
      expect([img.getAttribute("src"), img.getAttribute("alt")]).toEqual(["/my/api/upload-list/see-1.png", ""]);
      expect(img.style.transform).toMatch(/^translate\(.+px, .+px\) scale\(.+\)$/);
      expect(pane().querySelector("[data-preview-box]")).toBeTruthy();
      expect(pane().textContent).toBe("");
      expect(p.live()).toBe("5 elements listed.");
      expect(pane().querySelector("[data-preview-strip]")).toBeNull(); // full captures only
    });

    it("follows ↓ and hover (hover wins while the pointer is on the list); one crop at a time", async () => {
      const p = await openList();
      await loadImg();
      const transform = () => (pane().querySelector("[data-preview-img]") as HTMLImageElement).style.transform;
      const banner = transform();
      await p.key("End");
      const send = transform();
      expect(send).not.toBe(banner);
      await act(() => { p.$('[data-list-row="2"]')!.dispatchEvent(new (win().MouseEvent)("mouseover", { bubbles: true })); });
      await settle();
      expect(transform()).not.toBe(send);
      await act(() => { p.list().dispatchEvent(new (win().MouseEvent)("mouseout", { bubbles: true, relatedTarget: document.body })); });
      await settle();
      expect(transform()).toBe(send);
      expect(document.querySelectorAll("[data-preview-img]").length).toBe(1);
      expect(document.activeElement).toBe(p.list());
    });

    it("what the pane shows: no-size text, dashed clipped sides, and the full capture's location strip", async () => {
      await inTurn({
        "zero-size row": async () => {
          routes["/my/api/see/pick-capture"] = (b) => listCapture(b.mode, [LIST[0], [1, 20, 1300, 0, 0, 0, "button", "button", "Hidden", 0]]);
          await openList();
          expect(pane().dataset.previewState).toBe("nosize");
          expect(pane().textContent).toBe("This element has no size, so there is nothing to show.");
        },
        "clipped row (body in a page capture)": async () => {
          const p = await openList();
          await act(async () => { p.button("Show all elements")!.click(); });
          await settle();
          await p.key("Home");
          await loadImg();
          const box = pane().querySelector("[data-preview-box]") as HTMLElement;
          expect(box.getAttribute("data-preview-clipped")).toBe("top,bottom");
          expect([box.style.borderTopStyle, box.style.borderRightStyle, box.style.borderBottomStyle, box.style.borderLeftStyle]).toEqual(["dashed", "solid", "dashed", "solid"]);
        },
        "full capture: viewport box and element tick": async () => {
          const p = await openList("full");
          await p.key("End");
          await loadImg();
          const strip = pane().querySelector("[data-preview-strip]")!;
          expect((strip.querySelector("[data-preview-strip-tick]") as HTMLElement).style.top).toBe(`${(2530 / 3000) * 100}%`);
          expect((strip.querySelector("[data-preview-strip-viewport]") as HTMLElement).style.top).toBe("40%");
        },
      }, listRoutes);
    });

  });

  it("Show all elements lists every row; Clear on the list (§3e): no selection, first row active, scrolled to top, preview hint; tab and Show all kept", async () => {
    const p = await openList();
    const toggle = p.button("Show all elements")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { toggle.click(); });
    await settle();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(p.options().map((o) => o.dataset.listRow)).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    expect(p.live()).toBe("7 elements listed.");
    await p.key("End");
    await p.key("Enter");
    expect(p.$('[role=option][aria-selected="true"]')).toBeTruthy();
    p.list().scrollTop = 120;
    await act(async () => { (document.querySelector("[data-picker-clear]") as HTMLButtonElement).click(); });
    await settle();
    expect(p.$('[role=option][aria-selected="true"]')).toBeNull();
    expect(p.activeLabel()).toBe("body, (no name)");
    expect(p.list().scrollTop).toBe(0);
    expect((document.querySelector("[data-list-preview]") as HTMLElement).dataset.previewState).toBe("none");
    expect(document.activeElement).toBe(p.list());
    expect(p.button("Show all elements")!.getAttribute("aria-pressed")).toBe("true");
    expect(p.$("#selector-picker-tab-list")!.getAttribute("aria-selected")).toBe("true");
    expect(p.live()).toBe("Cleared. Pick an element or type a selector.");
  });

  it("tablist arrows switch tabs and move focus between them; the list's preview waits for the user", async () => {
    const p = await open();
    const pageTab = p.$<HTMLButtonElement>("#selector-picker-tab-page")!;
    await act(() => { pageTab.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "ArrowRight", bubbles: true })); });
    await settle();
    expect(document.activeElement!.id).toBe("selector-picker-tab-list");
    expect(p.$("[role=listbox]")).toBeTruthy();
    const pane = p.$("[data-list-preview]")!;
    expect([pane.dataset.previewState, pane.textContent]).toEqual(["none", "Move through the list to see each element here."]);
    await act(() => { (document.activeElement as HTMLElement).dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "ArrowLeft", bubbles: true })); });
    await settle();
    expect(document.activeElement!.id).toBe("selector-picker-tab-page");
    expect(p.$("[role=listbox]")).toBeNull();
    expect(p.$("[data-picker-frame]")!.className).not.toContain("hidden");
  });
});

// ---- Clear (§3e, OQ-19) and the locked-pick hover outline -------------------
describe("Clear: reset without closing (§3e)", () => {
  const clear = () => document.querySelector("[data-picker-clear]") as HTMLButtonElement;
  const CLEARED = "Cleared. Pick an element or type a selector.";

  it("aria-disabled (still focusable) with nothing to clear; then resets pick, field and card, keeps capture and zoom, focuses the screenshot, announces once", async () => {
    const p = await open();
    expect([clear().textContent, clear().getAttribute("aria-label")]).toEqual(["Clear", "Clear selection"]);
    expect([clear().getAttribute("aria-disabled"), clear().disabled]).toEqual(["true", false]);
    await act(() => { clear().click(); });
    await settle();
    expect(p.live()).not.toBe(CLEARED);
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.clickAt(1100, 1860);
    await act(() => { p.$<HTMLButtonElement>('[aria-label="Zoom in"]')!.click(); });
    expect(clear().getAttribute("aria-disabled")).toBeNull();
    await act(() => { clear().click(); });
    await settle();
    expect(p.$('[data-state="V3"]')).toBeNull();
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe("");
    expect(p.$("[data-kind-badge]")).toBeNull();
    expect(p.$("[data-zoom]")!.textContent).toBe("125%");
    expect(p.$("[data-freshness]")!.textContent).toContain("Captured");
    expect(document.activeElement).toBe(p.region());
    expect(p.live()).toBe(CLEARED);
    expect(document.querySelectorAll("#selector-picker [aria-live], #selector-picker [role=status]").length).toBe(1);
    expect(p.onClose).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.url === "/my/api/see/pick-capture").length).toBe(1);
    // Unlocked (P3): hover aims again.
    await p.hoverAt(1100, 1860);
    expect(p.$("[data-picker-box]")!.getAttribute("data-picker-box")).toBe("hover");
  });

  it("resets a typed draft with its S6 caution, a capture result (S7) and a pick miss (V5)", async () => {
    const p = await open();
    routes["/my/api/see/count"] = () => ({ success: true, data: { count: 0 } });
    await p.type("#nope");
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.$('[data-state="S6"]')).toBeTruthy();
    await act(() => { clear().click(); });
    await settle();
    expect(p.$('[data-state="S6"]')).toBeNull();
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe("");

    routes["/my/api/see/capture"] = () => ({ success: true, data: { path: "/u/see-2.png", url: "/u/see-2.png", marker: "[image: /u/see-2.png]", mode: "full" } });
    await act(async () => { p.button("Capture full")!.click(); });
    await settle();
    expect(p.$('[data-state="S7c"]')).toBeTruthy();
    await act(() => { clear().click(); });
    await settle();
    expect(p.$('[data-state="S7c"]')).toBeNull();
    expect(p.button("Capture full")).toBeTruthy();

    routes["/my/api/see/pick"] = () => ({ success: false, code: "miss", error: "x" });
    await p.clickAt(300, 1950);
    const MISS = "Can't identify an element here. Try the Element list, or type a selector.";
    expect(p.$('[data-state="V5"]')!.textContent).toBe(MISS);
    expect(p.$("[data-picker-alert]")!.textContent).toBe(MISS);
    expect(p.$('[data-state="V3"]')).toBeNull();
    await act(() => { clear().click(); });
    await settle();
    expect(p.$('[data-state="V5"]')).toBeNull();
    expect(clear().getAttribute("aria-disabled")).toBe("true");
  });

  it("a field edit after a pick unlocks: hover aims again and the old locked box is gone", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.clickAt(1100, 1860);
    expect(p.$("[data-picker-box]")!.getAttribute("data-picker-box")).toBe("locked");
    const pickedTag = p.$("[data-picker-tag]")!.textContent;
    // Edit the field: the pick belongs to the old text.
    await p.type('[data-testid="send"]');
    expect(p.$('[data-picker-box="locked"]')).toBeNull();
    // Hover aims again (not the locked/ghost branch), at a different element.
    await p.hoverAt(300, 1250);
    expect(p.$("[data-picker-box]")!.getAttribute("data-picker-box")).toBe("hover");
    expect(p.$("[data-picker-tag]")!.textContent).not.toBe(pickedTag);
    // Arrow keys step the hover ancestry, not the old pick's.
    const before = p.$<HTMLElement>("[data-picker-box]")!.style.width;
    await act(() => { p.region().dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "ArrowUp", bubbles: true })); });
    expect(p.$<HTMLElement>("[data-picker-box]")!.style.width).not.toBe(before);
    // Parent/Child buttons are back to their unlocked state.
    expect(p.button("↑ Parent")!.disabled).toBe(true);
  });

  it("a pick still in flight never re-locks or overwrites the field after a field edit (P3)", async () => {
    const p = await open();
    let release: (reply: Reply) => void = () => {};
    routes["/my/api/see/pick"] = () => new Promise<Reply>((r) => (release = r)) as unknown as Reply;
    await p.clickAt(1100, 1860);
    await p.type("#typed");
    await act(async () => { release(pickReply(idx('[data-testid="send"] > span'))); });
    await settle();
    expect(p.$('[data-picker-box="locked"]')).toBeNull();
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe("#typed");
  });

  it("dashed outline under the pointer while a pick is locked; no tag change, gone on leave", async () => {
    const p = await open();
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    await p.clickAt(1100, 1860);
    const tag = p.$("[data-picker-tag]")!.textContent;
    await p.hoverAt(300, 1250);
    const ghost = p.$('[data-picker-box="ghost"]')!;
    expect(ghost.className).toContain("outline-dashed");
    expect(ghost.className).toContain("outline-1");
    expect(ghost.className).not.toContain("shadow");
    expect(p.$('[data-picker-box="locked"]')).toBeTruthy();
    expect(p.$("[data-picker-tag]")!.textContent).toBe(tag);
    // React derives onPointerLeave from pointerout with a relatedTarget outside the region.
    await act(() => { p.region().dispatchEvent(new (win().PointerEvent)("pointerout", { pointerType: "mouse", bubbles: true, relatedTarget: document.body })); });
    expect(p.$('[data-picker-box="ghost"]') === null).toBe(true);
  });
});

// ---- Context image (§1b, OQ-20) ---------------------------------------------
describe("context image on Add to message (§1b)", () => {
  const FAILED = "Couldn't attach the screenshot; the selector was added.";
  let composed: { url: string; plan: any }[] = [];
  let uploadedIds: string[] = [];
  let cancelled: string[] = [];
  const attachOn = () => win().localStorage.removeItem(ATTACH_KEY);
  const fakeApi = (opts: { fail?: "compose" | "upload" } = {}) => {
    composed = [];
    contextImageApi.compose = async (url: string, plan: any) => {
      composed.push({ url, plan });
      if (opts.fail === "compose") throw new Error("no canvas");
      return new Blob(["jpeg"], { type: "image/jpeg" });
    };
    uploadedIds = [];
    cancelled = [];
    contextImageApi.upload = async (_blob: Blob, id: string) => {
      uploadedIds.push(id);
      if (opts.fail === "upload") throw new Error("413");
      return "/u/ctx-1.jpg";
    };
    contextImageApi.cancel = (id: string) => void cancelled.push(id);
  };
  const sendRun = `use-code-cli see '[data-testid="send"] > span'`;

  it("is on by default: a pick appends the boxed context image, the selector line and the sanitised page context (OQ-26), in one write", async () => {
    attachOn();
    fakeApi();
    routes["/my/api/see/pick-capture"] = () => captureWith({ pageUrl: "https://alice:secret@example.com/checkout?step=pay#frag" });
    const p = await open();
    expect(p.$<HTMLInputElement>("[data-picker-attach]")!.checked).toBe(true);
    routes["/my/api/see/pick"] = (b) => pickReply(b.i, { pageRequest: { method: "POST", target: "https://example.com/submit?step=pay" } });
    await p.clickAt(1100, 1860);
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.onAppend).toHaveBeenCalledTimes(1);
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock(sendRun, { shot: "/u/ctx-1.jpg", page: "https://example.com/checkout?step=pay#frag, request: POST https://example.com/submit?step=pay" }), "selector");
    expect(composed[0]!.url).toBe("/my/api/upload-list/see-1.png");
    expect(composed[0]!.plan.box).toEqual({ left: 1060, top: 652, width: 164, height: 32 });
    expect(composed[0]!.plan.label).toBe('[data-testid="send"] > span');
  });

  const sendRect = { x: 1060, y: 1852, w: 164, h: 32 };
  const found = (rects: unknown[], count = 1) => {
    routes["/my/api/see/count"] = () => ({ success: true, data: { count } });
    routes["/my/api/see/rect"] = () => ({ success: true, data: { count, rects } });
  };
  const NOT_SHOWN = "The selector was added without a screenshot: this part of the page is not in the picture.";
  const UNPLACED = "The selector was added without a screenshot: its place in the picture is not known.";

  it("a typed selector gets its element boxed, and the page URL without a method; each append has its own id and is never cancelled", async () => {
    attachOn();
    fakeApi();
    routes["/my/api/see/pick-capture"] = () => captureWith({ pageUrl: "https://example.com/orders?tab=open" });
    found([sendRect]);
    const p = await open();
    await p.type(".send");
    // Add before the typing pause is over: the place is looked up then.
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.onAppend.mock.calls as unknown[]).toEqual([[pickBlock("use-code-cli see '.send'", { shot: "/u/ctx-1.jpg", page: "https://example.com/orders?tab=open" }), "selector"]]);
    expect(composed[0]!.plan).toMatchObject({ box: { left: 1060, top: 652, width: 164, height: 32 }, label: ".send" });
    await p.type(".send2");
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.onAppend).toHaveBeenCalledTimes(2);
    expect(new Set(uploadedIds).size).toBe(2);
    // Not even by a later Clear.
    await act(async () => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await settle();
    expect(cancelled).toEqual([]);
  });

  it("a selector whose element the picture does not show goes without one, and says so", async () => {
    const rows: Record<string, { text?: string; reply?: () => void; notice: string }> = {
      "an @ref has no known place": { text: "@e12", notice: UNPLACED },
      "outside the visible part": { reply: () => found([{ x: 24, y: 14, w: 320, h: 36 }]), notice: NOT_SHOWN },
      "the page changed since the scan": { reply: () => found([{ ...sendRect, y: 1700 }]), notice: UNPLACED },
      "the first of several counts, not one that is shown": { reply: () => found([{ x: 24, y: 14, w: 320, h: 36 }, sendRect], 2), notice: NOT_SHOWN },
      "the lookup fails": { reply: () => { found([]); routes["/my/api/see/rect"] = () => ({ success: false, error: "gone", code: "unreachable" }); }, notice: UNPLACED },
    };
    await inTurn(Object.fromEntries(Object.entries(rows).map(([name, { text = ".x", reply, notice }]) => [name, async () => {
      attachOn();
      fakeApi();
      reply?.();
      const p = await open();
      await p.type(text);
      await act(async () => { p.button("Add to message")!.click(); });
      await settle();
      const [message, , said] = p.onAppend.mock.calls[0] as any[];
      expect(message).toContain(`- Close-up: for a picture of just this element, run: use-code-cli see '${text}'`);
      expect([message.includes("Screenshot"), said, composed.length]).toEqual([false, notice, 0]);
    }])));
  });

  it("a page that got narrower after the scan: the page names the scan's row, and the picture is boxed there", async () => {
    const row = idx('[data-testid="send"]');
    // Typed, then the lookup of the typing pause, then Add: 1 of 4 live tries had no place here.
    const attempt = (first: object | undefined, scan: Reply = {}, pause = 20) => async () => {
      attachOn();
      fakeApi();
      routes["/my/api/see/pick-capture"] = () => captureWith({ scanId: "s1" }, scan);
      routes["/my/api/see/rect"] = () => ({ success: true, data: { count: 1, rects: [{ x: 1028, y: 1840, w: 200, h: 56 }], first } });
      routes["/my/api/see/count"] = () => ({ success: true, data: { count: 1 } });
      const p = await open({ liveCountDebounceMs: pause });
      await p.type(".send");
      if (pause === 20) {
        await settle();
        expect(p.$("#selector-picker-field-note")!.textContent).toContain("1 match");
      }
      await act(async () => { p.button("Add to message")!.click(); });
      await settle();
      return { box: composed[0]?.plan.box, said: (p.onAppend.mock.calls[0] as any[])[2] };
    };
    const boxed = { left: 1028, top: 640, width: 228, height: 56 };
    const rows: Record<string, [ReturnType<typeof attempt>, object]> = {
      "the row of this scan": [attempt({ scan: "s1", i: row }), { box: boxed, said: undefined }],
      "the same when Add comes before the lookup": [attempt({ scan: "s1", i: row }, {}, 60_000), { box: boxed, said: undefined }],
      "not in this scan": [attempt({ scan: "s1", i: null }), { box: undefined, said: UNPLACED }],
      "a row of another scan says nothing": [attempt({ scan: "s2", i: row }), { box: undefined, said: UNPLACED }],
      "no answer, and no such place": [attempt(undefined), { box: undefined, said: UNPLACED }],
      "the picture was laid out differently": [attempt({ scan: "s1", i: row }, { pictureDiffers: true }), { box: undefined, said: UNPLACED }],
    };
    await inTurn(Object.fromEntries(Object.entries(rows).map(([name, [go, want]]) => [name, async () => { expect(await go()).toEqual(want as never); }])));
  });

  it("a pick on a picture that was laid out differently goes without it", async () => {
    attachOn();
    fakeApi();
    routes["/my/api/see/pick-capture"] = () => captureWith({}, { pictureDiffers: true });
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    const p = await open();
    await p.clickAt(1100, 1860);
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect([composed.length, (p.onAppend.mock.calls[0] as any[])[2]]).toEqual([0, UNPLACED]);
  });

  it("a typed selector is said to go without a screenshot before Add, once its place is looked up", async () => {
    attachOn();
    const p = await open({ liveCountDebounceMs: 20 });
    const told = () => p.$("[data-scan-warning]")?.textContent;
    found([sendRect]);
    await p.type(".send");
    await settle();
    expect(told()).toBeUndefined();
    found([{ x: 24, y: 14, w: 320, h: 36 }]);
    await p.type(".title");
    await settle();
    expect(told()).toBe("Your selection is not in this picture: the selector will be added without a screenshot.");
    await p.type("@e12");
    expect(told()).toBe("This selector's place in the picture is not known: it will be added without a screenshot.");
  });

  it("a picked element that moved since the scan is boxed where the picture has it", async () => {
    attachOn();
    fakeApi();
    routes["/my/api/see/pick"] = () => pickReply(idx('[data-testid="send"]'), { rect: { x: 1028, y: 1700, w: 228, h: 56 } });
    const p = await open();
    await p.clickAt(1100, 1845);
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(composed[0]!.plan.box).toEqual({ left: 1028, top: 640, width: 228, height: 56 });
  });

  it("a start-over while the place is looked up adds nothing", async () => {
    attachOn();
    fakeApi();
    found([sendRect]);
    const p = await open();
    let release: (reply: Reply) => void = () => {};
    routes["/my/api/see/rect"] = () => new Promise<Reply>((r) => (release = r)) as unknown as Reply;
    await p.type(".send");
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    await act(async () => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await act(async () => { release({ success: true, data: { count: 1, rects: [sendRect] } }); });
    await settle();
    expect([p.onAppend.mock.calls.length, composed.length]).toEqual([0, 0]);
  });

  it("an element that the picture left out goes without a context image, said before and after Add; in a whole tall picture it has one", async () => {
    attachOn();
    fakeApi();
    const scanWith = (y: number, height: number) => () => {
      const r = captureWith({ mode: "full", doc: { w: 1280, h: 10_000 }, width: 2560, height }) as any;
      return { ...r, data: { ...r.data, nodes: [[0, 100, y, 200, 40, -1, "button"]] } };
    };
    const rows: Record<string, { y: number; height: number; shot: boolean }> = {
      "below where the picture ends": { y: 9000, height: 16_384, shot: false },
      "in the part it shows": { y: 7000, height: 16_384, shot: true },
      "just as low, in a whole picture": { y: 9000, height: 20_000, shot: true },
    };
    const p = await open();
    for (const [name, { y, height, shot }] of Object.entries(rows)) await named(name, async () => {
      composed = [];
      p.onAppend.mockClear();
      routes["/my/api/see/pick-capture"] = scanWith(y, height);
      routes["/my/api/see/count"] = () => ({ success: true, data: { count: 1 } });
      routes["/my/api/see/pick"] = () => ({ success: true, data: { i: 0, selector: "#low", kind: "id", matchCount: 1, tag: "button", rect: { x: 100, y, w: 200, h: 40 }, verified: true, adjusted: false } });
      await act(() => { p.button("Rescan")!.click(); });
      await settle();
      await p.clickAt(200, y - p.layout!.st + 20);
      await settle();
      expect(!!p.$("[data-scan-warning]")?.textContent!.includes("the selector will be added without a screenshot")).toBe(!shot);
      await act(async () => { p.button("Add to message")!.click(); });
      await settle();
      const [text, , notice] = p.onAppend.mock.calls[0] as any[];
      expect(text).toContain("#low");
      expect([composed.length, text.includes("/u/ctx-1.jpg"), notice]).toEqual(shot ? [1, true, undefined] : [0, false, NOT_SHOWN]);
    });
  });

  it("a failed image appends the selector line alone, says so once, and cancels the id it no longer references", async () => {
    const failing = (fail: "compose" | "upload") => async () => {
      attachOn();
      fakeApi({ fail });
      found([sendRect]);
      const p = await open();
      await p.type(".send");
      await act(async () => { p.button("Add to message")!.click(); });
      await settle();
      expect(p.onAppend.mock.calls as unknown[]).toEqual([[pickBlock("use-code-cli see '.send'"), "selector", FAILED]]);
      expect(uploadedIds).toHaveLength(fail === "upload" ? 1 : 0);
      if (fail === "upload") expect(cancelled).toEqual(uploadedIds);
    };
    await inTurn({ "compose": failing("compose"), "upload": failing("upload") });
  });

  it("no capture (S8a): the selector line only, nothing drawn", async () => {
    attachOn();
    fakeApi();
    routes["/my/api/see/pick-capture"] = () => ({ success: false, error: "no browser", code: "unreachable" });
    const p = await open();
    await p.type("@e12");
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock("use-code-cli see '@e12'", { tail: " (content only, no size check)" }), "selector");
    expect(composed).toHaveLength(0);
  });

  it("the opt-out is remembered per browser and sends the selector alone", async () => {
    attachOn();
    fakeApi();
    const p = await open();
    const box = p.$<HTMLInputElement>("[data-picker-attach]")!;
    expect(box.closest("label")!.textContent).toBe("Attach a screenshot for context");
    await act(() => { box.click(); });
    expect(box.checked).toBe(false);
    expect(win().localStorage.getItem(ATTACH_KEY)).toBe("off");
    await p.type("@e12");
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.onAppend).toHaveBeenCalledWith(pickBlock("use-code-cli see '@e12'", { tail: " (content only, no size check)" }), "selector");
    expect(composed).toHaveLength(0);
    cleanIt({ withoutJsdom: true });
    const again = await open();
    expect(again.$<HTMLInputElement>("[data-picker-attach]")!.checked).toBe(false);
  });

  it("second guard (resetSeq): an upload that ignores the abort and still answers appends nothing and is cancelled by id", async () => {
    attachOn();
    fakeApi();
    found([sendRect]);
    let release: (path: string) => void = () => {};
    let seen: AbortSignal | undefined;
    contextImageApi.upload = (_blob: Blob, id: string, signal?: AbortSignal) => {
      uploadedIds.push(id);
      seen = signal;
      return new Promise<string>((r) => (release = r));
    };
    const p = await open();
    await p.type(".send");
    await act(async () => { p.button("Add to message")!.click(); });
    expect(p.button("Adding…")).toBeTruthy();
    await act(async () => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    expect(seen?.aborted).toBe(true);
    await act(async () => { release("/u/late.jpg"); });
    await settle();
    expect(p.onAppend).not.toHaveBeenCalled();
    expect(p.button("Add to message")).toBeTruthy();
    expect(uploadedIds).toHaveLength(1);
    expect(cancelled).toEqual(uploadedIds);
  });

  // OQ-21 (§1b.1): every reset aborts the flight; aborts are silent, real failures still notify.
  const abortable = () => {
    let uploads = 0;
    let seen: AbortSignal | undefined;
    contextImageApi.upload = (_blob: Blob, id: string, signal?: AbortSignal) => {
      uploads++;
      uploadedIds.push(id);
      seen = signal;
      return new Promise<string>((_, reject) => signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    };
    return { uploads: () => uploads, signal: () => seen };
  };

  it("Clear during compose: no upload request is sent, nothing appended, no notice", async () => {
    attachOn();
    fakeApi();
    found([sendRect]);
    let release: () => void = () => {};
    contextImageApi.compose = async (_url: string, _plan: any, signal?: AbortSignal) => {
      await new Promise<void>((r) => (release = r));
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      return new Blob(["jpeg"], { type: "image/jpeg" });
    };
    const up = abortable();
    const p = await open();
    await p.type(".send");
    await act(async () => { p.button("Add to message")!.click(); });
    await act(async () => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await act(async () => { release(); });
    await settle();
    expect(up.uploads()).toBe(0);
    expect(p.onAppend).not.toHaveBeenCalled();
    expect(p.$("[data-picker-alert]")!.textContent).not.toContain("Couldn't attach");
    expect(p.button("Add to message")).toBeTruthy();
  });

  it("a reset during the upload aborts the request, silently, and cancels exactly its id", async () => {
    type Picker = Awaited<ReturnType<typeof open>>;
    const during = (reset: (p: Picker) => Promise<unknown>) => async () => {
      attachOn();
      fakeApi();
    found([sendRect]);
      const up = abortable();
      const p = await open();
      await p.type(".send");
      await act(async () => { p.button("Add to message")!.click(); });
      expect(p.button("Adding…")).toBeTruthy();
      await reset(p);
      await settle();
      expect(up.signal()?.aborted).toBe(true);
      expect(p.onAppend).not.toHaveBeenCalled();
      expect(p.button("Adding…")).toBeUndefined();
      expect(uploadedIds).toHaveLength(1);
      expect(uploadedIds[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(cancelled).toEqual(uploadedIds);
    };
    await inTurn({
      "Clear": during((p) => act(async () => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); })),
      "field edit": during((p) => p.type("@e13")),
      "Rescan": during((p) => act(async () => { p.button("Rescan")!.click(); })),
    });
  });

  it("close (Esc → unmount) during the upload aborts it: the chat text and live region stay untouched", async () => {
    attachOn();
    fakeApi();
    found([sendRect]);
    const up = abortable();
    const chatRef = React.createRef<HTMLTextAreaElement>();
    const { container } = render(
      <ChatInput sessionId="s1" chatOpen chatRef={chatRef} sending={false} uploadedImage={null} onImageChange={() => {}} onSend={() => {}} />,
    );
    await act();
    chatRef.current!.value = "draft";
    await act(() => { (container.querySelector("#chat-pick") as HTMLButtonElement).click(); });
    await settle();
    const input = document.querySelector("#selector-picker-field") as HTMLInputElement;
    await act(() => {
      input.value = ".send";
      input.dispatchEvent(new (input.ownerDocument.defaultView as any).Event("input", { bubbles: true }));
    }, 10);
    const add = Array.from(document.querySelectorAll("#selector-picker button")).find((b) => b.textContent === "Add to message") as HTMLButtonElement;
    await act(async () => { add.click(); });
    await act(() => { document.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true })); });
    await settle();
    expect(document.querySelector("#selector-picker")).toBeNull();
    expect(up.signal()?.aborted).toBe(true);
    expect(chatRef.current!.value).toBe("draft");
    expect(container.querySelector("#chat-pick-live")!.textContent).toBe("");
  });

  it("ChatInput writes both lines in one append and announces the failure line when the image fails", async () => {
    attachOn();
    fakeApi({ fail: "upload" });
    found([sendRect]);
    const chatRef = React.createRef<HTMLTextAreaElement>();
    const { container } = render(
      <ChatInput sessionId="s1" chatOpen chatRef={chatRef} sending={false} uploadedImage={null} onImageChange={() => {}} onSend={() => {}} />,
    );
    await act();
    const openAndAdd = async () => {
      await act(() => { (container.querySelector("#chat-pick") as HTMLButtonElement).click(); });
      await settle();
      const input = document.querySelector("#selector-picker-field") as HTMLInputElement;
      await act(() => {
        input.value = ".send";
        input.dispatchEvent(new (input.ownerDocument.defaultView as any).Event("input", { bubbles: true }));
      }, 10);
      const add = Array.from(document.querySelectorAll("#selector-picker button")).find((b) => b.textContent === "Add to message") as HTMLButtonElement;
      await act(async () => { add.click(); });
      await settle();
    };
    await openAndAdd();
    expect(chatRef.current!.value).toBe(pickBlock("use-code-cli see '.send'"));
    expect(container.querySelector("#chat-pick-live")!.textContent).toBe(FAILED);

    fakeApi();
    found([sendRect]);
    chatRef.current!.value = "Look:";
    await openAndAdd();
    expect(chatRef.current!.value).toBe("Look:\n" + pickBlock("use-code-cli see '.send'", { shot: "/u/ctx-1.jpg" }));
    expect(container.querySelector("#chat-pick-live")!.textContent).toBe("Selector added to the message.");
  });

});

// ---------------------------------------------------------------------------
// §3g (mobile toolbar): below 1024px the toolbar is the view bar (1 row) + the
// rail (Row A) + the hint/checkbox row (Row B). Row *counts* are measured in a
// real browser against the spec's 375px mockup; these tests hold the structure,
// the copy and the accessible names, which a layout-less DOM can check.
// ---------------------------------------------------------------------------
describe("§3i element list floors in the sheet", () => {
  // The default beforeEach capture has no listable rows; this one does.
  const ROWS: any[] = [
    [0, 0, 0, 1280, 3000, -1, "body", "body", "", 0],
    [1, 0, 0, 1280, 56, 0, "header", "banner", "", 0],
    [2, 20, 10, 80, 20, 1, "a", "link", "Sessions", 1],
    [3, 0, 60, 1280, 600, 0, "main", "main", "", 0],
    [4, 20, 70, 640, 32, 3, "h1", "heading", "Chat", 0],
    [5, 340, 120, 320, 44, 3, "button", "button", "Send", 1],
    [6, 20, 120, 300, 44, 3, "div", "div", "plain", 0],
  ];
  const asSheet = async () => {
    win().matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
    routes["/my/api/see/pick-capture"] = (b) => {
      const base = pickCapture() as any;
      return { success: true, data: { ...base.data, capture: { ...base.data.capture, mode: b.mode ?? "page", scroll: { x: 0, y: 0 }, doc: { w: 1280, h: 3000 } }, nodes: ROWS } };
    };
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    routes["/my/api/see/tabs"] = () => ({ success: true, data: { tabs: [{ index: 2, titleFragment: "my/session/abc", focused: true }], focused: 2, focusedUrl: "http://localhost:3000/my/session/abc" } });
    const p = await open();
    await act(async () => { p.$<HTMLButtonElement>("#selector-picker-tab-list")!.click(); });
    await settle();
    return p;
  };

  describe("§3j filter input", () => {
    const input = (p: Awaited<ReturnType<typeof asSheet>>) => p.$<HTMLInputElement>("[data-picker-filter]")!;
    const typeIn = async (el: HTMLInputElement, value: string) => {
      const w = el.ownerDocument.defaultView as any;
      await act(() => {
        const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value")!.set!;
        setter.call(el, value);
        el.dispatchEvent(new w.Event("input", { bubbles: true }));
      });
    };
    /** The 200ms debounce plus the deferred render. */
    const settleFilter = () => act(async () => { await new Promise((r) => setTimeout(r, 260)); });

    it("T20 (T31): list open + filter text: focusing the filter closes the tab list (text kept), Escape clears the text, then closes the picker", async () => {
      const p = await asSheet();
      const el = input(p);
      await typeIn(el, "send");
      const chip = () => document.querySelector("[data-picker-tab-chip]") as HTMLButtonElement;
      await act(() => { chip().click(); });
      await settle();
      expect(document.querySelector("[data-picker-tab-list]")).toBeTruthy();
      // T23: Escape goes to whatever has focus; focus is never put back by hand.
      const esc = () => act(() => { (document.activeElement ?? document.body).dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      await act(() => { el.focus(); });
      // T31: focus left the list, so it is already closed; the text survives.
      expect(document.querySelector("[data-picker-tab-list]")).toBeNull();
      expect(el.value).toBe("send");
      expect(document.activeElement).toBe(el);
      expect(p.onClose).not.toHaveBeenCalled();
      await esc();
      expect(el.value).toBe("");
      expect(document.activeElement).toBe(el);
      expect(p.onClose).not.toHaveBeenCalled();
      await esc();
      expect(p.onClose).toHaveBeenCalledTimes(1);
    });

    it("typing in the labelled searchbox filters the rows, shows the match note, and the live region announces once", async () => {
      const p = await asSheet();
      expect([input(p).type, input(p).getAttribute("aria-controls"), input(p).getAttribute("aria-describedby")]).toEqual(["search", p.$("[data-picker-list]")!.id, "selector-picker-hint"]);
      expect(p.$('label[for="selector-picker-filter"]')).toBeTruthy();
      await typeIn(input(p), "send");
      await settleFilter();
      const rows = Array.from(document.querySelectorAll("[data-picker-list] [role=option]"));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => /send/i.test(r.getAttribute("aria-label") ?? ""))).toBe(true);
      expect(p.$("[data-list-note]")!.textContent).toContain("of");
      expect(p.$("[data-list-note]")!.textContent).toContain("elements match.");
      // The count is announced once per settled query, through the dialog live region.
      await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
      expect(p.$("[data-picker-live]")!.textContent).toBe("1 element matches.");
    });

    it("no match: the new copy, Clear filter brings the rows back; Show all still switches the base set under a filter", async () => {
      const p = await asSheet();
      await typeIn(input(p), "zzzz");
      await settleFilter();
      expect(p.$("[data-list-empty]")!.textContent).toContain('No elements match "zzzz".');
      expect(p.$("[data-picker-list]")!.className).toContain("min-h-[176px]");
      // §3j.1: the input renders only when the list has rows, so the empty state carries the
      // Clear filter button (and Show all elements); clicking it restores the list.
      const clear = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-list-empty] button")).find((b) => b.textContent?.trim() === "Clear filter")!;
      expect(clear).not.toBe(undefined);
      expect(Array.from(document.querySelectorAll("[data-list-empty] button")).some((b) => b.textContent?.trim() === "Show all elements")).toBe(true);
      await act(() => clear.click());
      await settleFilter();
      expect(p.$("[data-picker-filter]")).not.toBe(null);
      expect(document.querySelectorAll("[data-picker-list] [role=option]").length).toBeGreaterThan(0);
      await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
      expect(p.$("[data-picker-live]")!.textContent).toBe("No elements match.");
      // "plain" is a non-interesting div: no row with the interesting filter, one with Show all.
      await typeIn(input(p), "plain");
      await settleFilter();
      expect(document.querySelectorAll("[data-picker-list] [role=option]").length).toBe(0);
      const toggle = p.button("Show all elements")!;
      await act(() => toggle.click());
      await settle();
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelectorAll("[data-picker-list] [role=option]").length).toBe(1);
    });

    it("Escape in the input clears it and does not close the dialog", async () => {
      const p = await asSheet();
      const el = input(p);
      await typeIn(el, "send");
      await settleFilter();
      expect(el.value).toBe("send");
      await act(() => { el.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true })); });
      await settleFilter();
      expect(input(p).value).toBe("");
      expect(document.querySelector("#selector-picker")).not.toBe(null);
      expect(p.$('[aria-label="Clear filter"]')).toBe(null);
      // With empty text Escape closes as today: the same handler, propagated.
      await act(() => { input(p).dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true })); });
      await settle();
      expect(p.onClose).toHaveBeenCalled();
    });

  });

  it("height floors: the sheet's list keeps 176px and is the only part that scrolls; desktop keeps its own split", async () => {
    const classes = (selector: string) => document.querySelector(selector)!.className.split(/\s+/);
    await inTurn({
      "sheet": async () => {
        await asSheet();
        expect(classes("[data-picker-list]")).toEqual(expect.arrayContaining(["min-h-[176px]", "grow", "shrink", "basis-auto", "overflow-auto"]));
        expect(classes("[data-picker-list]")).not.toContain("min-h-0");
        expect(classes("[data-picker-list-panel]")).toContain("min-h-0");
        expect(classes("[data-picker-list-panel]")).not.toContain("min-h-40");
        // Room for the fixed 120px preview plus the list's floor.
        expect(classes("[data-picker-list-wrap]")).toContain("min-h-[312px]");
        expect(classes("[data-list-preview]")).toEqual(expect.arrayContaining(["h-[120px]", "shrink-0"]));
        expect(classes("[data-list-preview]")).not.toContain("hidden");
        const preview = document.querySelector("[data-list-preview]")!;
        expect(preview.compareDocumentPosition(document.querySelector("[data-picker-list]")!) & 4).toBe(4); // above the list
      },
      "desktop": async () => {
        routes["/my/api/see/pick-capture"] = () => captureWith({ scroll: { x: 0, y: 0 }, doc: { w: 1280, h: 3000 } }, { nodes: ROWS });
        const p = await open();
        await act(async () => { p.$<HTMLButtonElement>("#selector-picker-tab-list")!.click(); });
        await settle();
        expect(classes("[data-picker-list]")).toEqual(expect.arrayContaining(["min-h-0", "flex-auto"]));
        expect(classes("[data-picker-list]")).not.toContain("min-h-[176px]");
        expect(classes("[data-picker-list-panel]")).toContain("min-h-40");
        expect(classes("[data-list-preview]")).toEqual(expect.arrayContaining(["h-[176px]", "w-[264px]", "shrink-0"]));
      },
    });
  });
});

describe("SelectorPicker mobile toolbar (<1024px)", () => {
  /** A sheet on a phone: no desktop media query, coarse pointer. */
  const sheet = async (opts: { coarse?: boolean } = {}) => {
    const coarse = opts.coarse ?? true;
    win().matchMedia = (query: string) => ({
      matches: coarse && query === "(pointer: coarse)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    });
    routes["/my/api/see/pick"] = (b) => pickReply(b.i);
    return await open();
  };
  const rail = () => document.querySelector('[role=group][aria-label="Picker actions"]') as HTMLElement;
  const railWrap = () => document.querySelector("[data-picker-rail]") as HTMLElement;
  const groups = () => Array.from(rail().querySelectorAll("[data-rail-group]")) as HTMLElement[];
  const groupIds = () => groups().map((g) => g.getAttribute("data-rail-group"));
  const labelsIn = (el: Element) => Array.from(el.querySelectorAll("button")).map((b) => b.textContent!.trim());
  /** Every control of the toolbar, as a screen reader would name it. */
  const names = (root: Element) =>
    Array.from(root.querySelectorAll("button")).map((b) => b.getAttribute("aria-label") ?? b.textContent!.trim());

  it("is one rail row plus one status row, below the body scroller: every action in the rail, Add pinned outside it, no control twice", async () => {
    const p = await sheet();
    await p.clickAt(1100, 1860); // lock a pick so Parent/Child and the card are live
    expect(p.$("#selector-picker")!.getAttribute("data-variant")).toBe("sheet");
    const sticky = p.$("[data-picker-sticky]")!;
    // §3i.2 rule 9: the scroller's sibling, so the bar never paints over the listbox.
    expect(p.$("[data-picker-body]")!.contains(sticky)).toBe(false);
    expect(p.$("[data-picker-body]")!.nextElementSibling).toBe(sticky);
    // One scroller, and it is the only one.
    expect(document.querySelectorAll('[aria-label="Picker actions"]')).toHaveLength(1);
    expect(sticky.contains(rail())).toBe(true);
    // Row A: the groups, in the spec's order, each a labelled nested group.
    expect(groupIds()).toEqual(["refine", "capture", "view", "session"]);
    expect(groups().map((g) => g.getAttribute("aria-label"))).toEqual(["Refine", "Capture", "View", "Session"]);
    expect(labelsIn(rail())).toEqual(["↑ Parent", "↓ Child", "Capture ▶", "Page", "Full", "−", "+", "Fit", "Rescan", "Copy command", "Clear"]);
    // The primary is pinned: a sibling of the scroller's wrapper, never inside it.
    const add = p.$<HTMLButtonElement>('[aria-label="Add to message"]')!;
    expect(rail().contains(add)).toBe(false);
    expect(add.parentElement).toBe(railWrap().parentElement);
    // Row B: the hint and the one checkbox (Attach) share the row, and nothing else.
    // The Edit chip is a checkbox too, but it rides in the rail s Capture group.
    const rowB = p.$("#selector-picker-hint")!.parentElement!;
    expect(rowB.querySelectorAll("input[type=checkbox]")).toHaveLength(1);
    expect(rowB.querySelectorAll("button")).toHaveLength(0);
    expect(sticky.querySelectorAll("input[type=checkbox]")).toHaveLength(2);
    // The dividers are decoration only.
    expect(rail().querySelectorAll('[aria-hidden="true"]')).toHaveLength(3);
    const hooks = ["[data-picker-attach]", "[data-picker-clear]", "[data-zoom]", "#selector-picker-hint", '[aria-label="Add to message"]'];
    for (const h of hooks) expect([h, document.querySelectorAll(h).length]).toEqual([h, 1]);
    const ids = Array.from(document.querySelectorAll("#selector-picker [id]")).map((e) => e.id);
    expect(ids.length).toBe(new Set(ids).size);
    // 44px targets.
    expect(Array.from(rail().querySelectorAll("button")).filter((b) => !b.className.includes("min-h-11")).map((b) => b.textContent)).toEqual([]);
  });

  it("§3i.2 rule 9: desktop keeps the bar sticky inside the dialog scroller", async () => {
    const p = await open();
    const scroller = p.$("[data-picker-body]")!;
    const bar = p.$("[data-picker-sticky]")!;
    expect(scroller.contains(bar)).toBe(true);
    expect(bar.className.split(/\s+/)).toEqual(expect.arrayContaining(["sticky", "bottom-0", "z-10", "mt-auto"]));
    expect(document.querySelectorAll("[data-picker-sticky]")).toHaveLength(1);
  });

  it("short labels keep the full name as the accessible name (WCAG 2.5.3)", async () => {
    const p = await sheet();
    const tabs = Array.from(document.querySelectorAll("[role=tab]")).map((t) => [t.textContent, t.getAttribute("aria-label")]);
    expect(tabs).toEqual([["Page", "Pick on page"], ["List", "Element list"], ["Screen", "Desktop screen"]]);
    const capture = groups()[1]!;
    expect(Array.from(capture.querySelectorAll("button")).map((b) => [b.textContent!.trim(), b.getAttribute("aria-label")])).toEqual([
      ["Capture ▶", null],
      ["Page", "Capture page"],
      ["Full", "Capture full"],
    ]);
    const add = p.$<HTMLButtonElement>('[aria-label="Add to message"]')!;
    expect(add.textContent!.trim()).toBe("Add");
    // The checkbox's visible label *is* its accessible name: no aria-label to drift.
    const box = p.$<HTMLInputElement>("[data-picker-attach]")!;
    expect(box.getAttribute("aria-label")).toBeNull();
    expect(box.closest("label")!.textContent!.trim()).toBe("Attach screenshot");
    // Desktop keeps the long labels.
    expect(p.$("[data-freshness]")!.className).toContain("truncate");
  });

  it("the sheet reaches the same controls as the dialog (nothing is dropped)", async () => {
    const p = await sheet();
    await p.clickAt(1100, 1860);
    const sheetNames = names(p.$("#selector-picker")!);
    cleanIt({ withoutJsdom: true });
    win().matchMedia = (query: string) => ({ matches: query === "(min-width: 1024px)", media: query, addEventListener() {}, removeEventListener() {} });
    const d = await open();
    await d.clickAt(1100, 1860);
    const deskNames = names(d.$("#selector-picker")!);
    expect([...sheetNames].sort()).toEqual([...deskNames].sort());
  });

  it("the hint is the short copy for the state and stays the screenshot's description", async () => {
    const p = await sheet();
    const hint = () => p.$("#selector-picker-hint")!;
    expect(hint().textContent).toBe("Hold and drag to aim.");
    expect(hint().className).toContain("truncate");
    expect(p.region().getAttribute("aria-describedby")).toBe("selector-picker-hint");
    await p.clickAt(1100, 1860);
    expect(hint().textContent).toBe("Picked. ↑/↓ to refine.");
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-list")!.click(); });
    await settle();
    expect(hint().textContent).toBe("Picked. ↑/↓ to refine.");
  });

  it("the View group hides on the List tab but stays rendered and disabled without a capture (OQ-M1)", async () => {
    routes["/my/api/see/pick-capture"] = () => ({ success: false, error: "no browser", code: "browser" });
    await sheet();
    // Not ready: the View group is there, and every control in it is disabled.
    expect(groupIds()).toContain("view");
    const view = groups().find((g) => g.getAttribute("data-rail-group") === "view")!;
    expect(Array.from(view.querySelectorAll("button")).map((b) => [b.textContent!.trim(), b.disabled])).toEqual([
      ["−", true],
      ["+", true],
      ["Fit", true],
      ["Rescan", false], // the recovery action stays live, which is why it is in the rail
    ]);
    cleanIt({ withoutJsdom: true });
    const q = await sheet();
    await act(() => { q.$<HTMLButtonElement>("#selector-picker-tab-list")!.click(); });
    await settle();
    expect(groupIds()).toEqual(["refine", "capture", "session"]);
    // Hidden means not rendered: never hidden-but-focusable (§4c).
    expect(document.querySelector("[data-zoom]")).toBeNull();
  });

  it("the rail's capture group becomes Re-capture / Add command instead when a result arrives", async () => {
    const p = await sheet();
    await p.type("@e12");
    routes["/my/api/see/capture"] = () => ({
      success: true,
      data: { path: "/u/see-2.png", url: "/my/api/upload-list/see-2.png", marker: "[image: /u/see-2.png]", bytes: 1, w: 100, h: 50, dpr: 2, rect: { x: 0, y: 0, w: 100, h: 50 } },
    });
    await act(async () => { p.$<HTMLButtonElement>('[aria-label="Capture page"]')!.click(); });
    await settle();
    expect(labelsIn(groups()[1]!)).toEqual(["Re-capture"]);
    expect(groupIds()).toEqual(["refine", "capture", "view", "session"]);
  });

  it("data-overflow names the side that still hides content (the fades never lie)", async () => {
    await sheet();
    const el = rail();
    const box = (scrollWidth: number, clientWidth: number, scrollLeft: number) => {
      Object.defineProperty(el, "scrollWidth", { value: scrollWidth, configurable: true });
      Object.defineProperty(el, "clientWidth", { value: clientWidth, configurable: true });
      Object.defineProperty(el, "scrollLeft", { value: scrollLeft, configurable: true, writable: true });
    };
    const after = async () => {
      await act(() => { el.dispatchEvent(new (win().Event)("scroll", { bubbles: false })); });
      await settle();
      return railWrap().getAttribute("data-overflow");
    };
    const fades = () => Array.from(document.querySelectorAll("[data-rail-fade]")).map((f) => f.getAttribute("data-rail-fade"));
    // It fits: no fade at all.
    box(260, 260, 0);
    expect(await after()).toBe("none");
    expect(fades()).toEqual([]);
    // 965px of rail in a 260px window, at the left end: more lies to the right.
    box(965, 260, 0);
    expect(await after()).toBe("end");
    expect(fades()).toEqual(["end"]);
    box(965, 260, 200);
    expect(await after()).toBe("both");
    expect(fades()).toEqual(["start", "end"]);
    box(965, 260, 705);
    expect(await after()).toBe("start");
    expect(fades()).toEqual(["start"]);
  });

  it("§4d: the rail scrolls to the group the new state needs, and only on the transition", async () => {
    const p = await sheet();
    const seen: string[] = [];
    for (const g of groups()) {
      (g as any).scrollIntoView = () => seen.push(g.getAttribute("data-rail-group")!);
    }
    let left: any = null;
    (rail() as any).scrollTo = (o: { left: number }) => { left = o.left; };
    await p.clickAt(1100, 1860); // pick locks → Capture
    expect(seen).toEqual(["capture"]);
    await act(() => { p.button("↑ Parent")!.click(); });
    await settle();
    expect(seen).toEqual(["capture"]); // still picked: no transition, no scroll
    await act(() => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await settle();
    expect(left).toBe(0);
  });

});

describe("§3h browser tab selector", () => {
  const tabsReply = (tabs = [{ index: 2, titleFragment: "my/session/abc", focused: true }, { index: 3, titleFragment: "Example", focused: false }], focusedUrl: string | null = "http://localhost:3000/my/session/abc") =>
    ({ success: true, data: { tabs, focused: tabs.find((t) => t.focused)?.index ?? null, focusedUrl } });
  const chip = () => document.querySelector("[data-picker-tab-chip]") as HTMLButtonElement;
  const rows = () => Array.from(document.querySelectorAll("[data-tab-row]")) as HTMLElement[];

  const tabRoutes = () => {
    routes["/my/api/see/tabs"] = () => tabsReply();
    // The capture came from the focused tab, so the T4 banner can name it.
    routes["/my/api/see/pick-capture"] = () => {
      const r = pickCapture();
      return { ...r, data: { ...(r.data as any), capture: { ...(r.data as any).capture, pageUrl: "http://localhost:3000/my/session/abc" } } };
    };
  };
  beforeEach(tabRoutes);

  it("the chip names index and total; opening the list loads tabs and renders a real listbox with markers, not colour alone", async () => {
    await open();
    expect(chip().getAttribute("aria-label")).toBe("Browser tab: tab 2 of 2");
    expect(chip().textContent).toContain("Tab 2");
    await act(() => { chip().click(); });
    await settle();
    expect(calls.some((c) => c.url === "/my/api/see/tabs")).toBe(true);
    const lb = document.querySelector("[data-picker-tab-list]")!;
    expect(lb.getAttribute("role")).toBe("listbox");
    // The dialog anchors to the chip: the list needs its own width (w-80).
    expect(lb.className).toContain("w-80");
    expect(rows().map((r) => r.getAttribute("data-tab-row"))).toEqual(["2", "3"]);
    // The focused row carries the word marker and its URL; the others don't.
    expect(rows()[0]!.textContent).toContain("Focused");
    expect(rows()[0]!.textContent).toContain("http://localhost:3000/my/session/abc");
    expect(rows()[1]!.textContent).not.toContain("Focused");
    // aria-selected follows the focused tab when no pin is set.
    expect(rows()[0]!.getAttribute("aria-selected")).toBe("true");
    // The honest side-effect note.
    expect(lb.textContent).toContain("brings it to the front");
  });

  it("choosing a tab pins it (index + fragment) and never rescans: the capture stays, T4 offers Rescan or Keep", async () => {
    const p = await open();
    const before = calls.filter((c) => c.url === "/my/api/see/pick-capture").length;
    await act(() => { chip().click(); });
    await settle();
    await act(() => { rows()[1]!.click(); });
    await settle();
    // No new capture: switching never auto-rescans.
    expect(calls.filter((c) => c.url === "/my/api/see/pick-capture").length).toBe(before);
    expect(p.$("[data-state='T4']")).toBeTruthy();
    expect(p.$("[data-state='T4']")!.textContent).toContain("This capture is from tab 2");
    expect(p.$("[data-state='T4']")!.textContent).toContain("You're now on tab 3.");
    // Keep dismisses the banner; the capture is untouched.
    const keep = Array.from(p.$("[data-state='T4']")!.querySelectorAll("button")).find((b) => b.textContent === "Keep")!;
    await act(() => { keep.click(); });
    await settle();
    expect(p.$("[data-state='T4']")).toBeNull();
  });

  it("the chip names the tab the shown capture came from: a tab chosen since only after its Rescan", async () => {
    const p = await open();
    const from = (tab: number, tabTitle: string) => () => {
      const r = pickCapture();
      return { ...r, data: { ...(r.data as any), tab, tabTitle } };
    };
    const named = () => [chip().getAttribute("aria-label"), /Tab \d/.exec(chip().textContent!)?.[0]];
    await act(() => { chip().click(); });
    await settle();
    await act(() => { rows()[1]!.click(); });
    await settle();
    expect(named()).toEqual(["Browser tab: tab 2 of 2", "Tab 2"]);
    expect(p.$("[data-state='T4']")!.textContent).toContain("You're now on tab 3.");
    routes["/my/api/see/pick-capture"] = from(3, "Example");
    await act(() => { p.button("Rescan")!.click(); });
    await settle();
    expect(calls.filter((c) => c.url === "/my/api/see/pick-capture").at(-1)!.body.tab).toEqual({ index: 3, titleFragment: "Example" });
    expect(named()).toEqual(["Browser tab: tab 3 of 2", "Tab 3"]);
    expect(p.$("[data-state='T4']")).toBeNull();
  });

  it("T6/T7: a failed tab says so: no page (verbatim detail), browser unreachable (no tabs)", async () => {
    const rescanPinned = async (code: string, error: string) => {
      const p = await open();
      routes["/my/api/see/pick-capture"] = () => ({ success: false, error, code });
      await act(() => { chip().click(); });
      await settle();
      await act(() => { rows()[1]!.click(); });
      await settle();
      await act(() => { (Array.from(document.querySelectorAll("[data-state='T4'] button")).find((b) => b.textContent === "Rescan") as HTMLElement)!.click(); });
      await settle();
      return p.$("[data-state='T5']")!.textContent;
    };
    await inTurn({
      "no-page": async () => {
        expect(await rescanPinned("no-page", "No page found")).toContain("No page found");
      },
      "unreachable": async () => {
        routes["/my/api/see/tabs"] = () => ({ success: false, error: "No browser connected", code: "unreachable" });
        await open();
        await act(() => { chip().click(); });
        await settle();
        expect(document.querySelector("[data-picker-tab-list]")!.textContent).toContain("No open tabs.");
      },
    }, tabRoutes);
  });

  // T15: Escape closes the topmost layer only. The tab list (z-60) sits over
  // the picker: the first Escape closes the list, a second one the picker.
  const escapeOn = (target: EventTarget) =>
    act(() => { target.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

  it("T15: Escape in the open tab list closes only the list (focus to the chip); a second Escape closes the picker", async () => {
    const p = await open();
    // Let the dialog's opening focus (a 0ms timer onto the region) land first,
    // as it always has by the time a person opens the list; else it takes
    // focus back out of the freshly opened list.
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    await act(() => { chip().click(); });
    await settle();
    const lb = document.querySelector("[data-picker-tab-list]")!;
    expect(lb).toBeTruthy();
    // T23: this case is Escape with focus INSIDE the list (on its active option).
    expect(lb.contains(document.activeElement)).toBe(true);
    const before = calls.length;
    await escapeOn(document.activeElement ?? lb);
    await settle();
    expect(document.querySelector("[data-picker-tab-list]")).toBeNull();
    expect(document.querySelector("#selector-picker")).toBeTruthy();
    expect(p.onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(chip());
    expect(chip().getAttribute("aria-expanded")).toBe("false");
    // Nothing was torn down: no request since was aborted, none restarted.
    expect(calls.slice(0, before).filter((c) => c.signal?.aborted)).toEqual([]);
    expect(calls.length).toBe(before);
    await escapeOn(document.activeElement!);
    expect(p.onClose).toHaveBeenCalledTimes(1);
    expect(p.onAppend).not.toHaveBeenCalled();
  });

  it("T15/T23 (T31): focus leaving the list for the picker closes the list and stays put; Escape then closes the picker", async () => {
    const p = await open();
    await act(() => { chip().click(); });
    await settle();
    // Focus moved out of the list (e.g. Tab-ing on, or a click on the selector field).
    const field = document.querySelector("#selector-picker-field") as HTMLInputElement;
    await act(() => { field.focus(); });
    // T31: leaving the list completely closes it; T23: focus is not pulled to the chip.
    expect(document.querySelector("[data-picker-tab-list]")).toBeNull();
    expect(document.activeElement).toBe(field);
    expect(p.onClose).not.toHaveBeenCalled();
    await escapeOn(document.activeElement!);
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it("T15/T23: list open with focus dropped to BODY (a press that focuses nothing): Escape closes only the list, then the picker", async () => {
    const p = await open();
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    await act(() => { chip().click(); });
    await settle();
    // No destination (relatedTarget null): T31 keeps the list open.
    await act(() => { (document.activeElement as HTMLElement).blur(); });
    expect(document.activeElement).toBe(document.body);
    expect(document.querySelector("[data-picker-tab-list]")).toBeTruthy();
    await escapeOn(document.body);
    expect(document.querySelector("[data-picker-tab-list]")).toBeNull();
    expect(p.onClose).not.toHaveBeenCalled();
    // The focus that would be lost with the list goes to the chip (T23).
    expect(document.activeElement).toBe(chip());
    await escapeOn(document.activeElement!);
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it("T20 (T31): list open + text in the Selector field: focusing the field closes the list (text kept), Escape clears the text, then closes the picker", async () => {
    const p = await open();
    await p.type("#keep");
    await act(() => { chip().click(); });
    await settle();
    const field = document.querySelector("#selector-picker-field") as HTMLInputElement;
    await act(() => { field.focus(); });
    // T23: every Escape goes to whatever has focus, as a real keyboard does;
    // the test never puts focus back by hand.
    const esc = () => escapeOn(document.activeElement ?? document.body);
    // 1: T31: focus left the list, so the list is already closed; the typed
    // text survives and focus stays in the field.
    expect(document.querySelector("[data-picker-tab-list]")).toBeNull();
    expect(field.value).toBe("#keep");
    expect(document.activeElement).toBe(field);
    expect(p.onClose).not.toHaveBeenCalled();
    // 2: the text; the picker stays.
    await esc();
    expect(field.value).toBe("");
    expect(document.activeElement).toBe(field);
    expect(p.onClose).not.toHaveBeenCalled();
    // 3: the picker.
    await esc();
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  // T27: Enter/Space on the list's own buttons must activate that button, not
  // select the active tab row and close the list.
  const rescanButtons = () => Array.from(document.querySelectorAll("[data-picker-tab-list] button")) as HTMLButtonElement[];
  const keyOn = (el: Element, k: string) => {
    const e = new (win().KeyboardEvent)("keydown", { key: k, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    // The browser's native button activation on Enter/Space: happy-dom does not
    // synthesize a click from these keys, so drive the default action explicitly
    // when our handler did not preventDefault it (the bug was preventing it).
    if (!e.defaultPrevented) el.dispatchEvent(new (win().MouseEvent)("click", { bubbles: true, cancelable: true }));
    return e;
  };

  it("T27: Enter and Space on 'Rescan list' click Rescan and keep the list open", async () => {
    await open();
    for (const k of ["Enter", " "]) await named(k === " " ? "Space" : k, async () => {
      await act(() => { chip().click(); });
      await settle();
      const before = calls.filter((c) => c.url === "/my/api/see/tabs").length;
      const button = rescanButtons().find((b) => b.textContent === "Rescan list")!;
      expect(button).toBeTruthy();
      await act(() => { button.focus(); });
      await act(() => { keyOn(button, k); });
      await settle();
      // Rescan ran, the chip did not switch tabs, and the list stayed open.
      expect(calls.filter((c) => c.url === "/my/api/see/tabs").length).toBeGreaterThan(before);
      expect(document.querySelector("[data-picker-tab-list]")).toBeTruthy();
      expect(chip().getAttribute("aria-label")).toBe("Browser tab: tab 2 of 2");
      expect(document.activeElement).toBe(button);
      expect(rows()).toHaveLength(2);
      await escapeOn(button);
    });
  });

  it("T27: Enter and Space on the empty-state 'Rescan' button click Rescan and keep the list open", async () => {
    routes["/my/api/see/tabs"] = () => tabsReply([]);
    for (const k of ["Enter", " "]) await named(k === " " ? "Space" : k, async () => {
      // A fresh picker per key: the earlier key's Rescan has already scheduled
      // its own re-read, so keeping the same dialog open would race the next
      // assertion about the empty state.
      await act(() => { cleanIt({ withoutJsdom: true }); });
      await open();
      await act(() => { chip().click(); });
      await settle();
      const before = calls.filter((c) => c.url === "/my/api/see/tabs").length;
      const button = rescanButtons().find((b) => b.textContent === "Rescan")!;
      expect(button).toBeTruthy();
      expect(document.querySelector("[data-state='T1']")).toBeTruthy();
      await act(() => { button.focus(); });
      await act(() => { keyOn(button, k); });
      await settle();
      expect(calls.filter((c) => c.url === "/my/api/see/tabs").length).toBeGreaterThan(before);
      expect(document.querySelector("[data-picker-tab-list]")).toBeTruthy();
      expect(document.querySelector("[data-state='T1']")).toBeTruthy();
      await escapeOn(button);
      const close = document.querySelector('#selector-picker button[aria-label="Close"]') as HTMLButtonElement;
      await act(() => { close.click(); });
    });
  });

  it("T27: ↑/↓ move the one tabbable row; Enter and Space on it still select the tab and close the list", async () => {
    await open();
    for (const k of ["Enter", " "]) await named(k === " " ? "Space" : k, async () => {
      await act(() => { chip().click(); });
      await settle();
      if (k === "Enter") {
        const lb = document.querySelector("[data-picker-tab-list]")!;
        const arrow = (key: string) => act(() => { lb.dispatchEvent(new (win().KeyboardEvent)("keydown", { key, bubbles: true })); });
        const tabStops = () => rows().map((r) => r.getAttribute("tabindex"));
        expect(tabStops()).toEqual(["0", "-1"]);
        await arrow("ArrowDown");
        expect(tabStops()).toEqual(["-1", "0"]);
        await arrow("ArrowUp");
        expect(tabStops()).toEqual(["0", "-1"]);
      }
      // Focus the second option, then send the key to the listbox container
      // (the same shape as the existing "keyboard: Up/Down" test).
      await act(() => { rows()[1]!.focus(); });
      await act(() => { document.querySelector("[data-picker-tab-list]")!.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "ArrowDown", bubbles: true })); });
      const e = await act(() => keyOn(document.querySelector("[data-picker-tab-list]")!, k));
      await settle();
      expect(e.defaultPrevented).toBe(true);
      expect(document.querySelector("[data-picker-tab-list]")).toBeNull();
      expect(document.querySelector("[data-state='T4']")!.textContent).toContain("You're now on tab 3.");
    });
  });

  // ---- T31: leaving the list --------------------------------------------
  // happy-dom never moves focus on Tab, so each case checks two things: what
  // the list's own handlers do with the key (intercept or leave it native),
  // and how the list reacts to the focus move a browser then makes - a REAL
  // focus() call, which fires focusout with the true relatedTarget.
  const FOCUSABLE_T31 =
    'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';
  const list = () => document.querySelector("[data-picker-tab-list]") as HTMLElement | null;
  const rescanList = () => Array.from(list()!.querySelectorAll("button")).find((b) => b.textContent === "Rescan list") as HTMLButtonElement;
  const tabKey = (el: Element, shiftKey = false) =>
    act(() => {
      const e = new (win().KeyboardEvent)("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      return e;
    });
  /** A press as a browser starts it: pointerdown first (capture listeners see it), then the click. */
  const press = async (el: Element, { click = true } = {}) => {
    await act(() => { el.dispatchEvent(new (win().MouseEvent)("pointerdown", { bubbles: true, cancelable: true })); });
    if (click) await act(() => { (el as HTMLElement).click(); });
  };
  /** Open the list the way a person does, after the dialog's opening focus has landed. */
  const openList = async () => {
    const p = await open();
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    await act(() => { chip().click(); });
    await settle();
    expect(list()).toBeTruthy();
    expect(document.activeElement?.getAttribute("role")).toBe("option");
    return p;
  };
  const expectOpen = (open: boolean) => {
    expect(!!list()).toBe(open);
    expect(chip().getAttribute("aria-expanded")).toBe(String(open));
  };

  it("T31: Tab from a row closes the list and moves on to the next control after it (not the chip, not BODY)", async () => {
    await openList();
    const lb = list()!;
    const dialog = lb.closest('[role="dialog"]')!;
    const outside = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_T31)).filter((el) => !lb.contains(el));
    const expected = outside.find((el) => !!(lb.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))!;
    expect(expected).toBeTruthy();
    expect(expected).not.toBe(chip());
    const e = await tabKey(document.activeElement!);
    await settle();
    // The list moved focus itself (no native Tab in a test DOM) and the
    // dialog's trap left it there.
    expect(e.defaultPrevented).toBe(true);
    expectOpen(false);
    expect(document.activeElement).toBe(expected);
    expect(document.activeElement).not.toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("T31: Shift+Tab from a row is native and reaches Rescan list (open); Tab from Rescan list goes back to the row (open); Shift+Tab again leaves upward and closes", async () => {
    await openList();
    const row = document.activeElement as HTMLElement;
    // Shift+Tab from the row: not intercepted, so the browser moves to Rescan list.
    const back = await tabKey(row, true);
    expect(back.defaultPrevented).toBe(false);
    expect(rescanList().compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(() => { rescanList().focus(); });
    await settle();
    expectOpen(true);
    // Tab from Rescan list: native too (the active row, tabIndex 0, is next).
    const fwd = await tabKey(rescanList());
    expect(fwd.defaultPrevented).toBe(false);
    expect(row.tabIndex).toBe(0);
    await act(() => { row.focus(); });
    await settle();
    expectOpen(true);
    // Back up to Rescan list, then Shift+Tab out of the list: the browser
    // lands on the control above it (the chip). A keyboard move, so it closes.
    await act(() => { rescanList().focus(); });
    const up = await tabKey(rescanList(), true);
    expect(up.defaultPrevented).toBe(false);
    await act(() => { chip().focus(); });
    await settle();
    expectOpen(false);
    expect(document.activeElement).toBe(chip());
  });

  it("T31: the list closes when focus leaves it completely", async () => {
    const leave = async () => {
      const p = await openList();
      const elsewhere = p.$<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
      await act(() => { elsewhere.focus(); });
      await settle();
      expectOpen(false);
      expect(document.activeElement).toBe(elsewhere);
    };
    await inTurn({
      "desktop": leave,
      "mobile": async () => { asSheetMedia(); await leave(); },
    }, tabRoutes);
  });

  it("T31: desktop: a press inside the list keeps it; a press outside closes it and still does its job in the same click", async () => {
    const p = await openList();
    const reopen = async () => {
      await act(() => { chip().click(); });
      await settle();
      expectOpen(true);
    };
    await press(list()!.querySelector("span")!, { click: false });
    await settle();
    expectOpen(true);
    await named("Zoom in zooms", async () => {
      await press(p.$('button[aria-label="Zoom in"]')!);
      await settle();
      expectOpen(false);
      expect(p.$("[data-zoom]")!.textContent).toBe("125%");
    });
    for (const outside of ["[data-picker-view-bar]", "[data-picker-canvas]"]) {
      await named(outside, async () => {
        await reopen();
        await press(p.$(outside)!, { click: false });
        await settle();
        expectOpen(false);
      });
    }
  });

  it("T31: mobile: a stray press outside is the scrim's job; the scrim closes the list and returns focus to the chip", async () => {
    win().matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
    const p = await openList();
    await press(p.$("[data-picker-view-bar]")!, { click: false });
    await settle();
    expectOpen(true);
    await press(document.querySelector("[data-picker-tab-scrim]")!);
    await settle();
    expectOpen(false);
    expect(document.activeElement).toBe(chip());
  });

  it("T31: focus dropping to BODY keeps the list open: a mouse Rescan list in Safari, and the window losing and regaining focus", async () => {
    await openList();
    const row = document.activeElement as HTMLElement;
    await act(() => { rescanList().dispatchEvent(new (win().MouseEvent)("pointerdown", { bubbles: true, cancelable: true })); });
    // Safari: the press focuses nothing, so focus leaves the row for BODY (no relatedTarget).
    await act(() => { row.blur(); });
    expect(document.activeElement).toBe(document.body);
    await act(() => { rescanList().click(); });
    await settle();
    expectOpen(true);
    const active = rows()[0]!;
    await act(() => { active.focus(); });
    await act(() => {
      active.blur();
      window.dispatchEvent(new (win().FocusEvent)("blur"));
    });
    await settle();
    expectOpen(true);
    await act(() => {
      window.dispatchEvent(new (win().FocusEvent)("focus"));
      active.focus();
    });
    await settle();
    expectOpen(true);
    expect(document.activeElement).toBe(active);
  });

  it("T5/T31: Rescan sends the pinned tab; a tab-gone failure drops the pin, says so, and the list it opens by itself stays open", async () => {
    const p = await open();
    routes["/my/api/see/pick-capture"] = () => ({ success: false, error: "Tab 3 is gone or changed.", code: "tab-gone" });
    await act(() => { chip().click(); });
    await settle();
    await act(() => { rows()[1]!.click(); });
    await settle();
    expectOpen(false);
    const rescan = Array.from(document.querySelectorAll("[data-state='T4'] button")).find((b) => b.textContent === "Rescan") as HTMLElement;
    await press(rescan);
    await settle();
    expect(calls.filter((c) => c.url === "/my/api/see/pick-capture").at(-1)!.body).toEqual({ mode: "page", tab: { index: 3, titleFragment: "Example" } });
    expect(p.$("[data-state='T5']")!.textContent).toContain("That tab is gone or changed.");
    expect(chip().getAttribute("aria-label")).toBe("Browser tab: tab 2 of 2"); // the pin was dropped
    expectOpen(true);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expectOpen(true);
  });

  it("T31: a press on the chip while the list is open closes it once, with no close-then-reopen; a click with no press (keyboard) reopens it", async () => {
    await openList();
    const loads = calls.filter((c) => c.url === "/my/api/see/tabs").length;
    // The press: pointerdown, then the browser focuses the chip (focus leaves the list for it)...
    await act(() => { chip().dispatchEvent(new (win().MouseEvent)("pointerdown", { bubbles: true, cancelable: true })); });
    await act(() => { chip().focus(); });
    // ...which alone must not close it: the click is what closes.
    expectOpen(true);
    await act(() => { chip().click(); });
    await settle();
    expectOpen(false);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expectOpen(false);
    // No reopen: the list was not read again.
    expect(calls.filter((c) => c.url === "/my/api/see/tabs").length).toBe(loads);
    await act(() => { chip().click(); });
    await settle();
    expectOpen(true);
  });

  // ---- T31b: only controls that can really take focus --------------------
  // happy-dom focuses display:none elements (a browser does not) and loads no
  // Tailwind, so these tests add the CSS that hides them; checkVisibility()
  // then reports them as not rendered. What this proves: the code skips what
  // checkVisibility() calls hidden. What it does not: that a browser's real
  // Tab order matches (WANDA), or the no-checkVisibility fallback path.
  const withCss = async (css: string, run: () => Promise<void>) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    try {
      await run();
    } finally {
      style.remove();
    }
  };
  const isRendered = (el: Element) => (el as HTMLElement).checkVisibility();
  const pickerDialog = () => document.querySelector("#selector-picker") as HTMLElement;
  const renderedFocusables = () =>
    Array.from(pickerDialog().querySelectorAll<HTMLElement>(FOCUSABLE_T31)).filter(isRendered);

  it("T31b: Element list view at 390: Tab from a row skips the controls the view hides and lands on the next rendered one", async () => {
    await withCss(".hidden{display:none}", async () => {
      win().matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
      const p = await open();
      await act(async () => { p.$<HTMLButtonElement>("#selector-picker-tab-list")!.click(); });
      await settle();
      await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
      await act(() => { chip().click(); });
      await settle();
      const lb = list()!;
      expect(lb).toBeTruthy();
      expect(document.activeElement?.getAttribute("role")).toBe("option");
      const after = Array.from(pickerDialog().querySelectorAll<HTMLElement>(FOCUSABLE_T31)).filter(
        (el) => !lb.contains(el) && !!(lb.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
      );
      const firstShown = after.findIndex(isRendered);
      // The case is real: hidden matches (the page panel's screenshot) come first.
      expect(firstShown).toBeGreaterThan(0);
      const expected = after[firstShown]!;
      const e = await tabKey(document.activeElement!);
      await settle();
      expect(e.defaultPrevented).toBe(true);
      expectOpen(false);
      expect(document.activeElement).toBe(expected);
      expect(isRendered(document.activeElement!)).toBe(true);
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  it("T31b: when nothing else can take focus, Tab from a row falls back to the chip", async () => {
    // Every control in the picker hidden except the chip (and the rows, which are skipped anyway).
    const css =
      "#selector-picker button:not([data-picker-tab-chip]), #selector-picker input, #selector-picker [href], #selector-picker [tabindex]:not([role=option]) { display: none }";
    await withCss(css, async () => {
      await openList();
      const e = await tabKey(document.activeElement!);
      await settle();
      expect(e.defaultPrevented).toBe(true);
      expectOpen(false);
      expect(document.activeElement).toBe(chip());
    });
  });

  it("T31b: the dialog's Tab trap wraps between the RENDERED ends when a hidden control sits at either end", async () => {
    await withCss(".t31b-hidden{display:none}", async () => {
      await open();
      await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
      const dialog = pickerDialog();
      // A hidden control at each end, as a view's display:none group would be.
      const head = document.createElement("button");
      const tail = document.createElement("button");
      head.className = tail.className = "t31b-hidden";
      dialog.insertBefore(head, dialog.firstChild);
      dialog.appendChild(tail);
      try {
        const shown = renderedFocusables();
        const first = shown[0]!;
        const last = shown.at(-1)!;
        expect(first).not.toBe(head);
        expect(last).not.toBe(tail);
        await act(() => { last.focus(); });
        const fwd = await tabKey(last);
        expect(fwd.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(first);
        const back = await tabKey(first, true);
        expect(back.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(last);
      } finally {
        head.remove();
        tail.remove();
      }
    });
  });

});

describe("the picker checks the captured tab, never the one in front", () => {
  const P2 = { index: 2, titleFragment: "Session (http://localhost/my/session/abc)" };
  const P5 = { index: 5, titleFragment: "Addons (http://localhost/my/addon)" };
  const away = { success: false, error: "Tab 5 is not in front, so this can't be checked.", code: "tab-not-front" };
  const AWAY_TEXT = "Tab 5 is not in front, so this can't be checked. Rescan to bring it back.";
  const last = (url: string) => calls.filter((c) => c.url === `/my/api/see/${url}`).at(-1);
  beforeEach(() => {
    // The server names the tab it captured; no tab was ever chosen here.
    routes["/my/api/see/pick-capture"] = () => {
      const r = pickCapture();
      return { ...r, data: { ...(r.data as object), tab: 5, tabTitle: P5.titleFragment } };
    };
  });

  it("rect, count, pick and capture all name the captured tab, also when none was chosen", async () => {
    routes["/my/api/see/pick"] = (b) => pickReply(b.i ?? 0);
    routes["/my/api/see/count"] = () => ({ success: true, data: { count: 1 } });
    const p = await open({ liveCountDebounceMs: 5 });
    await p.clickAt(1100, 1860);
    await p.type("#x");
    await settle();
    expect(last("pick")!.body.tab).toEqual(P5);
    expect(last("rect")!.body).toEqual({ selector: "#x", tab: P5 });
    await act(() => { p.button("Add to message")!.click(); });
    await settle();
    expect(last("count")!.body).toEqual({ selector: "#x", tab: P5 });
    await act(() => { p.button("Capture full")!.click(); });
    await settle();
    expect(last("capture")!.body).toEqual({ full: true, tab: P5 });
  });

  it("another tab in front: says so, never 'No element matches', and Rescan asks for the captured tab", async () => {
    routes["/my/api/see/rect"] = () => away;
    const p = await open({ liveCountDebounceMs: 5 });
    await p.type('[data-column="main"]');
    await settle();
    const box = p.$("[data-state='T10']")!;
    expect(box.textContent).toContain(AWAY_TEXT);
    expect(p.live()).toBe(AWAY_TEXT);
    expect(p.$("[data-state='S6']")).toBeNull();
    expect(p.$("[data-live-count]")).toBeNull();
    await act(() => { (box.querySelector("button") as HTMLElement).click(); });
    await settle();
    expect(last("pick-capture")!.body).toEqual({ mode: "page", tab: P5 });
  });

  it("the message belongs to the text: an edit drops it, and a good answer replaces it", async () => {
    routes["/my/api/see/rect"] = (b) => (b.selector === "#a" ? away : { success: true, data: { count: 2, rects: [] } });
    const p = await open({ liveCountDebounceMs: 5 });
    await p.type("#a");
    await settle();
    expect(p.$("[data-state='T10']")).toBeTruthy();
    await p.type("#b");
    await settle();
    expect(p.$("[data-state='T10']")).toBeNull();
    expect(p.$("[data-live-count]")!.textContent).toContain("2 matches");
    // Nothing is behind now, so a plain Rescan follows the front tab as before.
    await act(() => { p.button("Rescan")!.click(); });
    await settle();
    expect(last("pick-capture")!.body).toEqual({ mode: "page" });
  });

  it("a pick on a page behind another tab says the same, in the pick's own error box", async () => {
    routes["/my/api/see/pick"] = () => away;
    const p = await open();
    await p.clickAt(1100, 1860);
    const box = p.$("[data-error-state='T10']")!;
    expect(box.textContent).toContain("Tab 5 is not in front, so this can't be checked.");
    expect(box.textContent).toContain("Rescan to bring it back.");
  });

  it("a captured tab that is gone gives the tab-gone answer for typing, Add and Capture", async () => {
    const gone = () => ({ success: false, error: "Tab 5 is gone or changed.", code: "tab-gone" });
    for (const url of ["rect", "count", "capture"]) routes[`/my/api/see/${url}`] = gone;
    const p = await open({ liveCountDebounceMs: 5 });
    await p.type("#x");
    await settle();
    expect(p.$("[data-state='T5']")!.textContent).toContain("That tab is gone or changed. Pick a tab again.");
    await act(() => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.onAppend).not.toHaveBeenCalled();
    await act(() => { p.button("Capture full")!.click(); });
    await settle();
    expect(p.$("[data-error-state='T5']")!.textContent).toContain("That tab is gone or changed.");
  });

  it("a tab chosen after the capture is not the captured one: requests keep the captured tab until Rescan", async () => {
    routes["/my/api/see/tabs"] = () => ({ success: true, data: { tabs: [{ ...P2, focused: false }, { ...P5, focused: true }], focused: 5, focusedUrl: null } });
    routes["/my/api/see/rect"] = () => away;
    const p = await open({ liveCountDebounceMs: 5 });
    await act(() => { (document.querySelector("[data-picker-tab-chip]") as HTMLElement).click(); });
    await settle();
    await act(() => { (document.querySelector("[data-tab-row='2']") as HTMLElement).click(); });
    await settle();
    await p.type("#x");
    await settle();
    expect(last("rect")!.body.tab).toEqual(P5);
    // Rescan goes to tab 2 now, so tab 5 is not promised back.
    expect(p.$("[data-state='T10']")!.textContent).not.toContain("bring it back");
    await act(() => { p.button("Rescan")!.click(); });
    await settle();
    expect(last("pick-capture")!.body).toEqual({ mode: "page", tab: P2 });
  });
});

describe("Desktop source tab (Phase B)", () => {
  /**
   * The desktop stream is a long-lived POST SSE: serve it from a controllable
   * body so a test decides when a frame, a heartbeat or an error arrives.
   */
  type DeskStream = { push: (payload: unknown) => void; close: () => void; cancelled: boolean };
  let desk: DeskStream | null;
  let deskFetches: number;
  let deskUrls: string[];
  let originalFetchForDesk: typeof fetch;
  const encoder = new TextEncoder();
  const deskStreamResponse = (signal?: AbortSignal | null): Response => {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream: DeskStream = {
      push: (payload) => controller?.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)),
      close: () => { controller?.close(); controller = null; },
      cancelled: false,
    };
    const body = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
      cancel() { controller = null; stream.cancelled = true; },
    });
    // Like a real fetch: aborting the request ends the body.
    signal?.addEventListener("abort", () => { stream.cancelled = true; controller = null; });
    desk = stream;
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const geometry = { region: { x: 0, y: 0, width: 1512, height: 982 }, pixels: { w: 1280, h: 800 } };
  const frame = (seq = 1) => ({ seq, ts: 400, mime: "image/jpeg", data: "AAAA", ...geometry });
  const status = () => document.querySelector("[data-desktop-status]")?.textContent ?? "";
  const toggle = () => document.querySelector("[data-desktop-toggle]") as HTMLButtonElement;
  const privacy = () => document.querySelector("[data-desktop-privacy]");
  const openDesktop = async () => {
    const p = await open();
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-desktop")!.click(); });
    await settle();
    return p;
  };

  const deskRoutes = () => {
    desk = null;
    deskFetches = 0;
    deskUrls = [];
    originalFetchForDesk = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).includes("/my/api/see/desktop/stream")) {
        deskFetches++;
        deskUrls.push(String(url));
        return deskStreamResponse(init?.signal);
      }
      return originalFetchForDesk(url as any, init);
    }) as typeof fetch;
  };
  beforeEach(deskRoutes);
  /** The reply of a desktop capture the editor can open. */
  const deskCaptured = (): Reply => ({ success: true, data: { marker: "[image: /u/desk.png]", path: "/u/desk.png", url: "/my/api/upload-list/desk.png", mode: "desktop", pixels: { width: 800, height: 600 } } });
  const pushFrame = async (payload: unknown = frame()) => {
    await act(() => { desk!.push(payload); });
    await settle();
  };
  const clickOn = async (selector: string) => {
    await act(() => { (document.querySelector(selector) as HTMLElement).click(); });
    await settle();
  };
  afterEach(() => { globalThis.fetch = originalFetchForDesk; });

  it("the privacy warning is up before the first frame; a frame shows in the same box; a heartbeat only updates the status text", async () => {
    await openDesktop();
    expect(privacy()!.textContent).toContain("Everything on screen");
    expect(deskFetches).toBe(1);
    expect(status()).toBe("Starting desktop capture…");
    const box = () => view().className.replace(/cursor-\S+/, "");
    const before = box();
    await act(() => { desk!.push(frame()); });
    await settle();
    expect(box()).toBe(before); // no layout jump
    const img = document.querySelector("[data-desktop-frame]") as HTMLImageElement;
    expect(img.src).toBe("data:image/jpeg;base64,AAAA");
    expect(status()).toBe("live · seq 1");
    expect(document.querySelector("[data-desktop-geometry]")!.textContent).toBe("1512×982 pt → 1280×800 px");
    await act(() => { desk!.push({ seq: 1, ts: 1600, ...geometry }); });
    await settle();
    expect(status()).toBe("live · seq 1 · no change");
    // Same <img> element: the picture was not repainted.
    expect(document.querySelector("[data-desktop-frame]")).toBe(img);
  });

  it("Stop keeps the last frame, labels it stopped and does not reconnect; Start reconnects and keeps the old frame until a new one", async () => {
    await openDesktop();
    await pushFrame(frame(2));
    await clickOn("[data-desktop-toggle]");
    expect(toggle().textContent).toBe("Start");
    expect(status()).toBe("Stopped · last frame seq 2");
    expect(document.querySelector("[data-desktop-frame]")).toBeTruthy();
    expect(document.querySelector("[data-desktop-stopped]")!.textContent).toBe("Stopped · last frame seq 2");
    expect(deskFetches).toBe(1);
    await clickOn("[data-desktop-toggle]");
    expect(deskFetches).toBe(2);
    expect(toggle().textContent).toBe("Stop");
    expect(status()).toBe("Starting desktop capture…");
    expect((document.querySelector("[data-desktop-frame]") as HTMLImageElement).alt).toBe("Desktop frame 2");
    await pushFrame(frame(1));
    expect(status()).toBe("live · seq 1");
  });

  it("the Desktop tab is reachable by arrow keys (page → list → desktop → page) and by mouse", async () => {
    const p = await open();
    const tab = (t: string) => p.$<HTMLButtonElement>(`#selector-picker-tab-${t}`)!;
    const arrow = async (from: string, key: string) => {
      await act(() => { tab(from).dispatchEvent(new (win().KeyboardEvent)("keydown", { key, bubbles: true })); });
      await settle();
    };
    await arrow("page", "ArrowLeft");
    expect(tab("desktop").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("desktop"));
    expect([tab("page").tabIndex, tab("list").tabIndex, tab("desktop").tabIndex]).toEqual([-1, -1, 0]);
    expect(tab("desktop").getAttribute("aria-controls")).toBe("selector-picker-panel-desktop");
    expect(p.$("#selector-picker-panel-desktop")!.getAttribute("role")).toBe("tabpanel");
    await arrow("desktop", "ArrowRight");
    expect(tab("page").getAttribute("aria-selected")).toBe("true");
    await arrow("page", "ArrowRight");
    await arrow("list", "ArrowRight");
    expect(tab("desktop").getAttribute("aria-selected")).toBe("true");
    await act(() => { tab("list").click(); });
    await settle();
    await act(() => { tab("desktop").click(); });
    await settle();
    expect(tab("desktop").getAttribute("aria-selected")).toBe("true");
    expect(p.live()).toBe("Starting desktop capture…");
  });

  it("<1024px: the Desktop controls are the sheet's bottom rail, outside the scroller, with 44px targets", async () => {
    win().matchMedia = (query: string) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} });
    const p = await openDesktop();
    const scroller = p.$("[data-picker-body]")!;
    const bar = p.$("[data-desktop-controls]")!;
    // No rail of the page tab here.
    expect(p.$('[role=group][aria-label="Picker actions"]')).toBeNull();
    expect((p.$("[data-desktop-edit]") as HTMLElement).className).toContain("min-h-11");
    // Like the sheet's action bar: the scroller's next sibling, so it never scrolls away.
    expect(scroller.contains(bar)).toBe(false);
    expect(scroller.nextElementSibling).toBe(bar);
    expect(bar.className.split(/\s+/)).toEqual(expect.arrayContaining(["flex", "shrink-0", "border-t", "bg-surface"]));
    expect(toggle().className).toContain("min-h-11");
    expect((p.$("[data-desktop-add]") as HTMLElement).className).toContain("min-h-11");
    // Stop/Start, the region line, Reset and Add all live in the rail.
    await act(() => { desk!.push(frame(1)); });
    await settle();
    layoutPreview();
    await drag([64, 40], [320, 200]);
    expect(bar.contains(p.$("[data-desktop-region]"))).toBe(true);
    const reset = p.$("[data-desktop-reset]") as HTMLElement;
    expect(bar.contains(reset)).toBe(true);
    expect(reset.className).toContain("min-h-11");
    // The privacy note stays at the top of the scrollable content.
    expect(scroller.contains(privacy())).toBe(true);
    // Back on the page tab the rail returns and still measures its overflow.
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-page")!.click(); });
    await settle();
    expect(p.$('[role=group][aria-label="Picker actions"]')).toBeTruthy();
    expect(p.$("[data-picker-rail]")!.getAttribute("data-overflow")).toBeTruthy();
  });

  it("a 501 shows the macOS-only text with no stream and no spinner", async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      String(url).includes("/my/api/see/desktop/stream")
        ? new Response("", { status: 501 })
        : originalFetchForDesk(url as any, init)) as typeof fetch;
    const p = await openDesktop();
    expect(status()).toBe("Desktop capture is macOS only.");
    expect(document.querySelector("[data-error-state]")!.textContent).toContain("Switch to Pick on page");
    // No pulsing placeholder: the unsupported state draws no spinner.
    expect(document.querySelector('[data-picker-desktop-panel] [data-state="V1"]')).toBeNull();
    expect(toggle().disabled).toBe(true);
    // The failure reaches the alert region, not just the visible text.
    expect(p.$("[data-picker-alert]")!.textContent).toBe("Desktop capture is macOS only.");
  });

  it("an error event shows ErrorBox with the permission hint and closes the stream, so it is not reconnected", async () => {
    await openDesktop();
    const first = desk!;
    await act(() => { first.push({ error: "screencapture failed (exit 1)" }); });
    await settle();
    const box = document.querySelector("[data-error-state]")!;
    expect(box.textContent).toContain("Desktop capture failed.");
    expect(box.textContent).toContain("Screen Recording");
    // Else the server's end-of-stream reads as a drop and restarts the capture loop.
    expect(first.cancelled).toBe(true);
    expect(deskFetches).toBe(1);
    expect(toggle().textContent).toBe("Start");
  });

  /** The preview paints the 1280x800 JPEG at 640x400 from the view's origin (no letterbox). */
  const layoutPreview = () => {
    const box = (w: number, h: number) => () => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0, toJSON() {} }) as DOMRect;
    (document.querySelector("[data-desktop-frame]") as HTMLElement).getBoundingClientRect = box(640, 400);
    (document.querySelector("[data-desktop-view]") as HTMLElement).getBoundingClientRect = box(640, 400);
  };
  const view = () => document.querySelector("[data-desktop-view]") as HTMLElement;
  const regionText = () => document.querySelector("[data-desktop-region]")?.textContent ?? "";
  const drag = async (from: [number, number], to: [number, number]) => {
    const ptr = (type: string, [x, y]: [number, number]) =>
      act(() => { view().dispatchEvent(new (win().PointerEvent)(type, { clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: "mouse", bubbles: true })); });
    await ptr("pointerdown", from);
    await ptr("pointermove", to);
    await ptr("pointerup", to);
    await settle();
  };
  const key = async (k: string, extra: KeyboardEventInit = {}) => {
    await act(() => { view().dispatchEvent(new (win().KeyboardEvent)("keydown", { key: k, bubbles: true, ...extra })); });
    await settle();
  };

  it("a drag (not a click) selects a region with the measured scale and restarts the stream; the stale frame cannot be dragged or edited", async () => {
    await openDesktop();
    await act(() => { desk!.push(frame(1)); });
    await settle();
    layoutPreview();
    expect(regionText()).toBe("Region: full screen");
    expect(deskUrls[0]).toBe("/my/api/see/desktop/stream?display=1");
    await drag([100, 100], [101, 101]); // a click
    expect(deskFetches).toBe(1);
    expect(document.querySelector("[data-desktop-selection]")).toBeNull();
    // 640x400 displayed for 1512x982 points: (64,40)-(320,200) px -> 151,98 605×393 pt.
    await drag([64, 40], [320, 200]);
    expect(deskFetches).toBe(2);
    expect(deskUrls[1]).toBe("/my/api/see/desktop/stream?region=151,98,605,393&display=1");
    expect(regionText()).toBe("Region: 151,98 · 605×393");
    // The old picture stays, marked stale, until the new region's first frame.
    expect(document.querySelector("[data-desktop-frame]")!.hasAttribute("data-stale")).toBe(true);
    expect(document.querySelector("[data-desktop-stale]")).toBeTruthy();
    await drag([10, 10], [200, 200]);
    await key("Enter");
    expect(deskFetches).toBe(2);
    expect(document.querySelector("[data-desktop-selection]")).toBeNull();
    expect(view().hasAttribute("data-region-editing")).toBe(false);
    expect(view().className).not.toContain("cursor-crosshair");
    await act(() => { desk!.push({ ...frame(1), region: { x: 151, y: 98, width: 605, height: 393 }, pixels: { w: 1210, h: 786 } }); });
    await settle();
    expect(document.querySelector("[data-desktop-frame]")!.hasAttribute("data-stale")).toBe(false);
  });

  it("Stop/Start keeps the region; Reset to full screen drops it", async () => {
    await openDesktop();
    await act(() => { desk!.push(frame(1)); });
    await settle();
    layoutPreview();
    await drag([64, 40], [320, 200]);
    await act(() => { toggle().click(); });
    await settle();
    await act(() => { toggle().click(); });
    await settle();
    expect(deskUrls.at(-1)).toBe("/my/api/see/desktop/stream?region=151,98,605,393&display=1");
    await act(() => { (document.querySelector("[data-desktop-reset]") as HTMLButtonElement).click(); });
    await settle();
    expect(deskUrls.at(-1)).toBe("/my/api/see/desktop/stream?display=1");
    expect(regionText()).toBe("Region: full screen");
    expect(document.querySelector("[data-desktop-reset]")).toBeNull();
  });

  it("switching to Desktop drops the browser-only chrome, keeps the page preview mounted but hidden, and closes its stream on the way back", async () => {
    const p = await open();
    const chrome = () => ({
      chip: !!p.$("[data-picker-tab-chip]"),
      freshness: !!p.$("[data-freshness]"),
      zoom: !!p.$('[role=group][aria-label="Zoom"]'),
      rescan: !!p.button("Rescan"),
      parent: !!p.button("↑ Parent"),
      child: !!p.button("↓ Child"),
      viewBar: !!p.$("[data-picker-view-bar]"),
      editChip: !!p.$("[data-picker-edit]"),
      pageFooter: !!p.$("[data-picker-sticky]"),
    });
    const all = { chip: true, freshness: true, zoom: true, rescan: true, parent: true, child: true, viewBar: true, editChip: true, pageFooter: true };
    const pagePanel = () => p.$("#selector-picker-panel-page")!;
    const pageHidden = () => pagePanel().className.split(/\s+/).includes("hidden");
    const panel = pagePanel();
    const img = p.$("[data-picker-region] img");
    expect(pageHidden()).toBe(false);
    expect(chrome()).toEqual(all);
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-desktop")!.click(); });
    await settle();
    expect(chrome()).toEqual({ chip: false, freshness: false, zoom: false, rescan: false, parent: false, child: false, viewBar: false, editChip: false, pageFooter: false });
    expect(pagePanel()).toBe(panel);
    expect(pageHidden()).toBe(true);
    // The body starts with the privacy warning: nothing displayed above it.
    const shown = Array.from(p.$("[data-picker-body]")!.children).filter((el) => !el.className.split(/\s+/).includes("hidden"));
    expect(shown[0]!.id).toBe("selector-picker-panel-desktop");
    expect(shown[0]!.firstElementChild!.hasAttribute("data-desktop-privacy")).toBe(true);
    const stream = desk!;
    expect(stream.cancelled).toBe(false);
    // What stays: navigation, the warning, and the desktop's own controls.
    expect(document.querySelectorAll("[role=tab]")).toHaveLength(3);
    expect(privacy()).toBeTruthy();
    expect(toggle()).toBeTruthy();
    expect(p.$("[data-desktop-add]")).toBeTruthy();
    expect(p.$("[data-desktop-region]")).toBeTruthy();
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-page")!.click(); });
    await settle();
    expect(chrome()).toEqual(all);
    expect(stream.cancelled).toBe(true);
    expect(pagePanel()).toBe(panel);
    expect(pageHidden()).toBe(false);
    expect(p.$("[data-picker-region] img")).toBe(img);
    await clickOn("#selector-picker-tab-list");
    expect(pageHidden()).toBe(true);
    expect(p.$("[data-picker-list-panel]")).toBeTruthy();
    await clickOn("#selector-picker-tab-desktop");
    expect(p.$("[data-picker-list-panel]")).toBeNull();
    expect(deskFetches).toBe(2); // a new stream
  });

  describe("the tablist is the header's source switch", () => {
    const header = () => document.querySelector("[data-picker-header]") as HTMLElement;
    const tablist = () => document.querySelector("[role=tablist]") as HTMLElement;

    it("sits in the header next to the title, not in the body, and is named Capture source", async () => {
      const p = await open();
      expect(document.querySelectorAll("[role=tablist]")).toHaveLength(1);
      expect(header().contains(tablist())).toBe(true);
      expect(p.$("[data-picker-body]")!.contains(tablist())).toBe(false);
      expect(tablist().getAttribute("aria-label")).toBe("Capture source");
      expect(tablist().previousElementSibling!.id).toBe("selector-picker-title");
      expect(p.$("#selector-picker")!.getAttribute("aria-labelledby")).toBe("selector-picker-title");
      const tabs = Array.from(document.querySelectorAll("[role=tab]")).map((t) => [t.textContent, t.getAttribute("aria-selected")]);
      expect(tabs).toEqual([["Pick on page", "true"], ["Element list", "false"], ["Desktop", "false"]]);
    });

    it("has a row of its own below 1024px: it scrolls, and its tabs keep their full label and 44px", async () => {
      const has = (el: Element, ...classes: string[]) => classes.filter((c) => !el.className.split(/\s+/).includes(c));
      await open();
      expect([header().className.includes("flex-col"), has(header(), "items-center")]).toEqual([false, []]);
      cleanIt({ withoutJsdom: true });
      win().matchMedia = (query: string) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} });
      await open();
      expect(header().contains(tablist())).toBe(true);
      expect([has(header(), "flex-col"), has(tablist(), "flex", "w-full", "overflow-x-auto")]).toEqual([[], []]);
      expect(Array.from(tablist().children).map((tab) => has(tab, "min-h-11", "shrink-0", "grow"))).toEqual([[], [], []]);
    });
  });

  it("the selector field, its note row and the scan error are absent on the Desktop tab and return unchanged on page", async () => {
    routes["/my/api/see/pick-capture"] = () => ({ success: false, code: "unreachable", error: "Screenshot failed: connect ECONNREFUSED 127.0.0.1:9222" });
    const p = await open();
    await p.type("#nope");
    await settle();
    const present = () => ({
      field: !!p.$("#selector-picker-field"),
      label: !!p.$('label[for="selector-picker-field"]'),
      note: !!p.$("#selector-picker-field-note"),
      scanError: !!p.$('[data-error-state="S8a"]'),
    });
    expect(present()).toEqual({ field: true, label: true, note: true, scanError: true });
    const errorText = p.$('[data-error-state="S8a"]')!.textContent;
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-desktop")!.click(); });
    await settle();
    expect(present()).toEqual({ field: false, label: false, note: false, scanError: false });
    // The tablist and the Desktop panel are unaffected.
    expect(document.querySelectorAll("[role=tab]")).toHaveLength(3);
    expect(privacy()).toBeTruthy();
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-page")!.click(); });
    await settle();
    expect(present()).toEqual({ field: true, label: true, note: true, scanError: true });
    expect(p.$<HTMLInputElement>("#selector-picker-field")!.value).toBe("#nope");
    expect(p.$('[data-error-state="S8a"]')!.textContent).toBe(errorText);
  });

  it("a browser capture result is not shown on the Desktop tab and is still there back on page", async () => {
    const p = await open();
    routes["/my/api/see/capture"] = () => ({ success: true, data: { path: "/u/see-2.png", url: "/my/api/upload-list/see-2.png", marker: "[image: /u/see-2.png]", mode: "element", selector: "#a", rect: { x: 0, y: 0, width: 320, height: 44 }, dpr: 2, pixels: { width: 640, height: 88 } } });
    await p.type("#a");
    await act(async () => { p.button("Capture ▶")!.click(); });
    await settle();
    expect(p.$('[data-state="S7"]')).toBeTruthy();
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-desktop")!.click(); });
    await settle();
    expect(p.$('[data-state="S7"]')).toBeNull();
    await act(() => { p.$<HTMLButtonElement>("#selector-picker-tab-page")!.click(); });
    await settle();
    expect(p.$('[data-state="S7"]')!.textContent).toContain("✓ MATCH");
  });

  it("keyboard: arrows and Space never scroll the dialog; Enter edits, arrows move, Shift+arrows resize, Esc cancels without closing, Enter applies", async () => {
    const p = await openDesktop();
    await act(() => { desk!.push(frame(1)); });
    await settle();
    layoutPreview();
    view().focus();
    const prevented = async (k: string) => {
      const ev = new (win().KeyboardEvent)("keydown", { key: k, bubbles: true, cancelable: true });
      await act(() => { view().dispatchEvent(ev); });
      return ev.defaultPrevented;
    };
    for (const k of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "]) expect([k, await prevented(k)]).toEqual([k, true]);
    expect(await prevented("Tab")).toBe(false); // Tab must keep moving focus
    // Outside editing they select nothing.
    expect(document.querySelector("[data-desktop-selection]")).toBeNull();
    await key("Enter");
    expect(view().hasAttribute("data-region-editing")).toBe(true);
    // While editing, the line and the selection tag use the same x,y,w,h.
    expect(regionText()).toBe("Region: 378,246,756,491");
    expect(document.querySelector("[data-desktop-selection]")!.textContent).toBe("378,246,756,491");
    expect(document.querySelector("[data-desktop-selection]")).toBeTruthy();
    await key("ArrowRight");
    await key("ArrowDown", { shiftKey: true });
    expect(regionText()).toBe("Region: 388,246,756,501");
    await key("Escape");
    expect(p.onClose).not.toHaveBeenCalled();
    expect(view().hasAttribute("data-region-editing")).toBe(false);
    expect(regionText()).toBe("Region: full screen");
    expect(deskFetches).toBe(1);
    await key("Enter");
    await key("ArrowLeft");
    await key("Enter");
    expect(deskUrls.at(-1)).toBe("/my/api/see/desktop/stream?region=368,246,756,491&display=1");
  });

  it("the hint says what can be done now; region null (probe failed): no drag, not-allowed cursor, viewing and Add still work", async () => {
    await openDesktop();
    const hint = () => document.querySelector("#selector-picker-hint")!.textContent;
    expect(hint()).toBe("Starting desktop capture…");
    await pushFrame();
    expect(hint()).toBe("Drag to capture a region, or press Enter, then arrow keys to move, Shift+arrow keys to resize, Enter to apply, Escape to cancel.");
    await act(() => { desk!.push({ ...frame(1), region: null }); });
    await settle();
    layoutPreview();
    expect(hint()).toBe("Region unavailable: the capture scale could not be measured.");
    expect(view().className).toContain("cursor-not-allowed");
    expect(document.querySelector("[data-desktop-region-unavailable]")!.textContent).toBe("Region unavailable: the capture scale could not be measured.");
    await drag([64, 40], [320, 200]);
    await key("Enter");
    expect(deskFetches).toBe(1);
    expect(document.querySelector("[data-desktop-selection]")).toBeNull();
    expect(document.querySelector("[data-desktop-frame]")).toBeTruthy();
    expect((document.querySelector("[data-desktop-add]") as HTMLButtonElement).disabled).toBe(false);
  });

  it("S3e: closing the picker aborts a desktop capture in flight; nothing is appended for it", async () => {
    routes["/my/api/see/desktop/capture"] = () => new Promise<Reply>(() => {}) as unknown as Reply;
    const p = await openDesktop();
    await act(() => { desk!.push(frame()); });
    await settle();
    await act(() => { (document.querySelector("[data-desktop-add]") as HTMLButtonElement).click(); });
    await settle();
    const deskCaps = () => calls.filter((c) => c.url === "/my/api/see/desktop/capture");
    expect(deskCaps().map((c) => c.signal?.aborted)).toEqual([false]);
    cleanIt({ withoutJsdom: true });
    expect(deskCaps().map((c) => c.signal?.aborted)).toEqual([true]);
    // Nothing was appended for the aborted capture (no DESKTOP_ATTACH_FAILED line either).
    expect(p.onAppend).not.toHaveBeenCalled();
  });

  it("Add waits for a frame; a failed capture appends the line alone and leaves the stream running; a good one appends its marker, never the editor", async () => {
    routes["/my/api/see/desktop/capture"] = () => ({ success: false, error: "Desktop capture failed: no permission", code: "unreachable" });
    const p = await openDesktop();
    expect(p.$<HTMLButtonElement>("[data-desktop-add]")!.disabled).toBe(true);
    await pushFrame();
    await clickOn("[data-desktop-add]");
    expect(p.onAppend.mock.calls as unknown[]).toEqual([["Desktop capture (from the desktop preview):\n- Re-capture: to take this picture, run: use-code-cli see --desktop --display 1\n- Where: display 1", "selector", "Couldn't attach the desktop screenshot; the command was added."]]);
    // The add failed, not the stream: no error box, and Stop still reads Stop.
    expect(document.querySelector("[data-error-state]")).toBeNull();
    expect(toggle().textContent).toBe("Stop");
    expect(status()).toBe("live · seq 1");
    p.onAppend.mockClear();
    routes["/my/api/see/desktop/capture"] = deskCaptured;
    await clickOn("[data-desktop-add]");
    // Like a selector append: the marker line, then the command that reproduces it.
    expect(p.onAppend.mock.calls).toEqual([["Desktop capture (from the desktop preview):\n- Screenshot: [image: /u/desk.png]\n- Re-capture: to take this picture again, run: use-code-cli see --desktop --display 1\n- Where: display 1", "image"]]);
    expect(p.$("[data-picker-editor]")).toBeNull();
  });

  // ---- Capture & edit on the Desktop tab -------------------------------------
  // Edit is a plain button there (one capture method on that tab), with Add
  // staying the one-step path. The editor is the page tab's, mounted from a
  // desktop capture, so these tests reuse the shared editor helpers above.

  it("≥1024px: the Desktop bar is the dialog's sticky footer: Stop/Start, Edit, Add in order, both disabled until a frame", async () => {
    const p = await openDesktop();
    const bar = p.$("[data-desktop-controls]")!;
    const edit = p.$<HTMLButtonElement>("[data-desktop-edit]")!;
    const add = p.$<HTMLButtonElement>("[data-desktop-add]")!;
    expect(p.$("[data-picker-body]")!.contains(bar)).toBe(true);
    expect(bar.className.split(/\s+/)).toEqual(expect.arrayContaining(["sticky", "bottom-0"]));
    for (const part of ["[data-desktop-status]", "[data-desktop-region]"]) expect([part, bar.contains(p.$(part))]).toEqual([part, true]);
    expect(Array.from(bar.querySelectorAll("button")).filter((b) => [toggle(), edit, add].includes(b))).toEqual([toggle(), edit, add]);
    expect([edit.textContent, edit.getAttribute("aria-label"), add.textContent]).toEqual(["Edit", "Capture and edit", "Add to message"]);
    expect([edit.disabled, add.disabled]).toEqual([true, true]);
    await pushFrame();
    expect([edit.disabled, add.disabled]).toEqual([false, false]);
  });

  it("Edit captures, pauses the preview and gives the editor the body; Cancel appends nothing and the preview runs again", async () => {
    const p = await openDesktop();
    routes["/my/api/see/desktop/capture"] = deskCaptured;
    await pushFrame();
    const before = deskFetches;
    const panelHidden = () => p.$("[data-picker-desktop-panel]")!.className.split(/\s+/).includes("hidden");
    expect(panelHidden()).toBe(false);
    await clickOn("[data-desktop-edit]");
    expect(p.$("[data-picker-editor]")).not.toBeNull();
    expect(p.$("[role=tablist]")).toBeNull();
    // Hidden, not unmounted, and paused: the stream is not reopened under the editor.
    expect(panelHidden()).toBe(true);
    expect(deskFetches).toBe(before);
    await clickOn("[data-editor-cancel]");
    expect(p.$("[data-picker-editor]")).toBeNull();
    expect(panelHidden()).toBe(false);
    expect(p.onAppend).not.toHaveBeenCalled();
    expect(deskFetches).toBe(before + 1);
  });

  it("Edit: Done appends the EDITED path plus the edited line; no marks appends the original", async () => {
    const p = await openDesktop();
    routes["/my/api/see/desktop/capture"] = () => ({ success: true, data: { marker: "[image: /u/desk.png]", path: "/u/desk.png", url: "/my/api/upload-list/desk.png", mode: "desktop", pixels: { width: 800, height: 600 } } });
    routes["/my/api/upload"] = () => ({ success: true, path: "/u/desk-edited.png" });
    await act(() => { desk!.push(frame()); });
    await settle();
    // No marks: Done keeps the original path and adds no edited line.
    await act(() => { (p.$("[data-desktop-edit]") as HTMLButtonElement).click(); });
    await settle();
    await act(() => { (p.$("[data-editor-done]") as HTMLButtonElement).click(); });
    await settle();
    expect(p.onAppend).toHaveBeenCalledTimes(1);
    expect(String(p.onAppend.mock.calls[0]![0])).toContain("[image: /u/desk.png]");
    expect(String(p.onAppend.mock.calls[0]![0])).not.toContain("Marked up by the user");
    expect(p.$("[data-picker-editor]")).toBeNull();
    // With marks: the editor uploads a flattened copy and Done appends that path.
    await act(() => { desk!.push(frame()); });
    await settle();
    await act(() => { (p.$("[data-desktop-edit]") as HTMLButtonElement).click(); });
    await settle();
    await withCanvas(async () => {
      await stroke();
      await act(async () => { (p.$("[data-editor-done]") as HTMLButtonElement).click(); });
      await settleSave();
    });
    expect(p.onAppend).toHaveBeenCalledTimes(2);
    const edited = String(p.onAppend.mock.calls[1]![0]);
    expect(edited).toContain("[image: /u/desk-edited.png]");
    expect(edited).not.toContain("[image: /u/desk.png]");
    expect(edited).toContain("Marked up by the user");
  });

  it("Edit: Cancel WITH marks asks first; a real pointer click on Discard appends nothing and resumes the preview", async () => {
    const p = await openDesktop();
    routes["/my/api/see/desktop/capture"] = () => ({ success: true, data: { marker: "[image: /u/desk.png]", path: "/u/desk.png", url: "/my/api/upload-list/desk.png", mode: "desktop", pixels: { width: 800, height: 600 } } });
    await act(() => { desk!.push(frame()); });
    await settle();
    const before = deskFetches;
    await act(() => { (p.$("[data-desktop-edit]") as HTMLButtonElement).click(); });
    await settle();
    await withCanvas(async () => { await stroke(); });
    await act(() => { (p.$("[data-editor-cancel]") as HTMLButtonElement).click(); });
    await settle();
    // Still open: the confirm is inline, never a silent drop.
    expect(p.$("[data-picker-editor]")).not.toBeNull();
    expect(p.$("[data-editor-discard]")).not.toBeNull();
    // A real press, release and click (not .click() alone): what a user does.
    const discard = p.$("[data-editor-discard]")!;
    for (const type of ["pointerdown", "pointerup", "click"]) {
      const e = new (win().Event)(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "pointerId", { configurable: true, value: 1 });
      Object.defineProperty(e, "button", { configurable: true, value: 0 });
      await act(() => { discard.dispatchEvent(e); });
    }
    await settle();
    expect(p.$("[data-picker-editor]")).toBeNull();
    expect(p.onAppend).not.toHaveBeenCalled();
    expect(p.$("[data-picker-desktop-panel]")).not.toBeNull();
    expect(deskFetches).toBe(before + 1);
  });

  describe("Capture screen menu (display, phase 1)", () => {
    const builtIn = { index: 1, name: "Color LCD", width: 1512, height: 982, origin: { x: 0, y: 0 } };
    const dell = { index: 2, name: "DELL", width: 2560, height: 1440, origin: { x: 1512, y: -458 } };
    const screenMenu = () => document.querySelector('select[aria-label="Capture screen"]') as HTMLSelectElement | null;
    const choose = async (value: string) => {
      await act(() => {
        const sel = screenMenu()!;
        sel.value = value;
        sel.dispatchEvent(new (win().Event)("input", { bubbles: true }));
        sel.dispatchEvent(new (win().Event)("change", { bubbles: true }));
      });
      await settle();
    };
    // The menu reads the spaces route; Space-less displays are the phase-1 menu.
    const listing = (displays: unknown[]) => { routes["/my/api/see/desktop/spaces"] = () => ({ success: true, displays, permissions: { screenRecording: null } }); };

    it("groups one option per display in the controls above the region line, defaults to the main display, and has no merged option", async () => {
      listing([builtIn, dell]);
      await openDesktop();
      const sel = screenMenu()!;
      expect(sel.value).toBe("1");
      const groups = Array.from(sel.querySelectorAll("optgroup")).map((g) => [g.getAttribute("label"), Array.from(g.querySelectorAll("option")).map((o) => [o.value, o.textContent])]);
      expect(groups).toEqual([
        ["Display 1 (Color LCD, 1512×982)", [["1", "Display 1 · current screen"]]],
        ["Display 2 (DELL, 2560×1440)", [["2", "Display 2 · current screen"]]],
      ]);
      expect(Array.from(sel.querySelectorAll("option")).map((o) => o.value)).not.toContain("all");
      expect(deskUrls).toEqual(["/my/api/see/desktop/stream?display=1"]);
      expect(document.querySelector("[data-desktop-controls]")!.contains(sel)).toBe(true);
      expect(sel.compareDocumentPosition(document.querySelector("[data-desktop-region]")!) & win().Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("a region on a display streams as region + display and Add sends both and names --display", async () => {
      let body: unknown;
      routes["/my/api/see/desktop/capture"] = (b: unknown) => {
        body = b;
        return { success: true, data: { marker: "[image: /u/desk.png]", path: "/u/desk.png", url: "/u" } };
      };
      listing([builtIn, dell]);
      const p = await openDesktop();
      await choose("2");
      await act(() => { desk!.push(frame(1)); });
      await settle();
      layoutPreview();
      await drag([64, 40], [320, 200]);
      // Display-relative region (the server adds the display's origin for -R).
      expect(deskUrls.at(-1)).toBe("/my/api/see/desktop/stream?region=151,98,605,393&display=2");
      await act(() => { desk!.push({ ...frame(2), region: { x: 151, y: 98, width: 605, height: 393 } }); });
      await settle();
      await act(() => { (document.querySelector("[data-desktop-add]") as HTMLButtonElement).click(); });
      await settle();
      expect(body).toEqual({ region: "151,98,605,393", display: 2 });
      expect(p.onAppend).toHaveBeenCalledWith("Desktop capture (from the desktop preview):\n- Screenshot: [image: /u/desk.png]\n- Re-capture: to take this picture again, run: use-code-cli see --desktop --display 2 --region 151,98,605,393\n- Where: display 2", "image");
    });

    it("choosing a display reopens the stream once with ?display=N and drops the old region (it belonged to the other screen)", async () => {
      listing([builtIn, dell]);
      await openDesktop();
      await act(() => { desk!.push(frame(1)); });
      await settle();
      layoutPreview();
      await drag([64, 40], [320, 200]);
      expect(regionText()).not.toBe("Region: full screen");
      const before = deskFetches;
      await choose("2");
      expect(regionText()).toBe("Region: full screen");
      expect(deskUrls.at(-1)).toBe("/my/api/see/desktop/stream?display=2");
      expect(deskFetches).toBe(before + 1);
      await choose("1");
      expect(deskUrls.at(-1)).toBe("/my/api/see/desktop/stream?display=1");
      expect(deskFetches).toBe(before + 2);
    });

    it("unknown origin: says why, and region selection is off while capture and viewing keep working", async () => {
      listing([builtIn, { ...dell, origin: null }]);
      await openDesktop();
      await choose("2");
      expect(document.querySelector("[data-desktop-display-note]")!.textContent).toBe("Region selection is unavailable on screen 2: its position on the desktop could not be read.");
      // Even a frame carrying geometry cannot be dragged on this display.
      await act(() => { desk!.push(frame(1)); });
      await settle();
      layoutPreview();
      await drag([64, 40], [320, 200]);
      expect(regionText()).toBe("Region: full screen");
      expect(deskUrls.at(-1)).toBe("/my/api/see/desktop/stream?display=2");
      expect(document.querySelector("[data-desktop-frame]")).toBeTruthy();
      expect((document.querySelector("[data-desktop-add]") as HTMLButtonElement).disabled).toBe(false);
      await choose("1");
      expect(document.querySelector("[data-desktop-display-note]")).toBeNull();
    });

    it("no menu without displays to list", async () => {
      await inTurn({
        "the route fails (not macOS)": async () => {
          routes["/my/api/see/desktop/spaces"] = () => ({ success: false, error: "Desktop capture needs macOS screencapture." });
          await openDesktop();
          expect(screenMenu()).toBeNull();
        },
        "empty list": async () => {
          listing([]);
          await openDesktop();
          expect(screenMenu()).toBeNull();
        },
      }, deskRoutes);
    });

    describe("Spaces: another Space's windows are captured WITHOUT switching the screen", () => {
      const withSpaces = { ...builtIn, spaces: [{ index: 1, uuid: "a", current: true }, { index: 2, uuid: "b", current: false }] };
      const spacesListing = (permissions: { screenRecording: boolean | null } = { screenRecording: true }) => {
        routes["/my/api/see/desktop/spaces"] = () => ({ success: true, displays: [withSpaces], permissions });
      };
      /** Desktop captures (the plain capture route); a Space never goes through it. */
      const captures = () => calls.filter((c) => c.url === "/my/api/see/desktop/capture").map((c) => c.body);
      const winRoutes = () => calls.filter((c) => c.url === "/my/api/see/desktop/windows").map((c) => c.body);
      const windowCaptures = () => calls.filter((c) => c.url === "/my/api/see/desktop/window-capture").map((c) => c.body);
      const listWindows = (reply: Reply) => { routes["/my/api/see/desktop/windows"] = () => reply; };
      const twoWindows = { success: true, windows: [{ id: 501, app: "Safari", title: "Docs", width: 1200, height: 800 }, { id: 502, app: "Notes", title: "", width: 600, height: 500 }] };
      /** Nothing that switches Spaces exists anymore. */
      const noSwitchUi = () => {
        expect(document.querySelector("[data-desktop-space-confirm]")).toBeNull();
        expect(document.querySelector("[data-desktop-space-switch]")).toBeNull();
      };
      const add = async () => {
        await act(() => { (document.querySelector("[data-desktop-add]") as HTMLButtonElement).click(); });
        await settle();
      };
      const pick = async (id: number) => {
        await act(() => { (document.querySelector(`[data-desktop-window="${id}"]`) as HTMLButtonElement).click(); });
        await settle();
      };

      it("the menu: each Space, then whole screen, with a privacy note; one Space per display adds neither", async () => {
        const labels = () => Array.from(screenMenu()!.querySelectorAll("option")).map((o) => o.textContent);
        const note = () => document.querySelector("[data-desktop-privacy] [data-desktop-spaces-privacy]");
        await inTurn({
          "two Spaces": async () => {
            spacesListing();
            await openDesktop();
            expect(labels()).toEqual(["Display 1 space 1 · current", "Display 1 space 2", "Display 1 whole screen"]);
            expect(note()!.textContent).toBe("Choosing another Space lists its windows; the window you pick is captured without switching the screen.");
          },
          "one Space": async () => {
            routes["/my/api/see/desktop/spaces"] = () => ({ success: true, displays: [{ ...builtIn, spaces: [withSpaces.spaces[0]] }], permissions: { screenRecording: true } });
            await openDesktop();
            expect(labels()).not.toContain("Display 1 space 2");
            expect(note()).toBeNull();
          },
        }, deskRoutes);
      });

      it("without Screen Recording other Spaces are disabled options with the reason, and cannot be chosen; every string is plain English", async () => {
        spacesListing({ screenRecording: false });
        await openDesktop();
        const other = Array.from(screenMenu()!.querySelectorAll("option")).find((o) => o.value === "1:2")!;
        expect(other.disabled).toBe(true);
        expect(other.textContent).toBe("Display 1 space 2 (Needs Screen Recording permission)");
        await choose("1:2");
        expect(winRoutes()).toEqual([]);
        expect(deskUrls).toEqual(["/my/api/see/desktop/stream?display=1"]);
        const cjk = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
        const texts = [document.querySelector("[data-desktop-controls]")!.textContent!, document.querySelector("[data-desktop-privacy]")!.textContent!, ...Array.from(screenMenu()!.querySelectorAll("optgroup")).map((g) => g.getAttribute("label")!)];
        for (const t of texts) expect([t, cjk.test(t)]).toEqual([t, false]);
      });

      it("S3e: closing the picker aborts a window capture in flight (the window buttons wait while it runs)", async () => {
        spacesListing();
        listWindows(twoWindows);
        routes["/my/api/see/desktop/window-capture"] = () => new Promise<Reply>(() => {}) as unknown as Reply;
        await openDesktop();
        await choose("1:2");
        await pick(501);
        const caps = () => calls.filter((c) => c.url === "/my/api/see/desktop/window-capture");
        expect(caps().map((c) => [c.body.window, c.signal?.aborted])).toEqual([[501, false]]);
        cleanIt({ withoutJsdom: true });
        expect(caps().map((c) => [c.body.window, c.signal?.aborted])).toEqual([[501, true]]);
      });

      it("choosing a Space (current or not) lists its windows: no confirmation, no switch, no capture; whole screen lists none", async () => {
        spacesListing();
        listWindows(twoWindows);
        await openDesktop();
        await choose("1:1");
        expect(winRoutes()).toEqual([{ display: 1, space: 1 }]);
        await choose("1:2");
        expect(winRoutes()).toEqual([{ display: 1, space: 1 }, { display: 1, space: 2 }]);
        const group = document.querySelector('[role=group][aria-label="Windows on space 2 (captured without switching)"]')!;
        expect(Array.from(group.querySelectorAll("[data-desktop-window]")).map((b) => b.textContent)).toEqual(["Safari — Docs", "Notes"]);
        expect(captures()).toEqual([]);
        expect(windowCaptures()).toEqual([]);
        noSwitchUi();
        await choose("1");
        expect(winRoutes()).toHaveLength(2);
        expect(document.querySelector("[data-desktop-windows]")).toBeNull();
      });

      it("Edit on a picked window edits its image (no new capture); Done appends the window message: ORIGINAL path without marks, EDITED path with them", async () => {
        spacesListing();
        listWindows(twoWindows);
        routes["/my/api/see/desktop/window-capture"] = () => ({ success: true, data: { marker: "[image: /u/w.png]", path: "/u/w.png", url: "/my/api/upload-list/w.png" } });
        routes["/my/api/upload"] = () => ({ success: true, path: "/u/w-edited.png" });
        const p = await openDesktop();
        await act(() => { desk!.push(frame(1)); });
        await settle();
        await choose("1:2");
        await pick(501);
        expect(windowCaptures()).toEqual([{ window: 501 }]);
        await act(() => { (document.querySelector("[data-desktop-edit]") as HTMLButtonElement).click(); });
        await settle();
        expect(p.$("[data-picker-editor]")).not.toBeNull();
        // The editor's image is the window's capture, and nothing was re-captured.
        expect((p.$("[data-picker-editor] img") as HTMLImageElement).getAttribute("src")).toBe("/my/api/upload-list/w.png");
        expect(windowCaptures()).toEqual([{ window: 501 }]);
        expect(captures()).toEqual([]);
        await clickOn("[data-editor-done]");
        const plain = String(p.onAppend.mock.calls[0]![0]);
        expect(plain).toContain("- Screenshot: [image: /u/w.png]");
        expect(plain).not.toContain("Marked up by the user");
        p.onAppend.mockClear();
        await clickOn("[data-desktop-edit]");
        await withCanvas(async () => {
          await stroke();
          await act(async () => { (p.$("[data-editor-done]") as HTMLButtonElement).click(); });
          await settleSave();
        });
        expect(p.onAppend).toHaveBeenCalledTimes(1);
        const [text, what] = p.onAppend.mock.calls[0]!;
        expect(what).toBe("image");
        expect(String(text)).toContain("- Screenshot: [image: /u/w-edited.png]");
        expect(String(text)).toContain("- Where: display 1, space 2, window: Safari");
        expect(String(text)).toContain("Marked up by the user");
        // No display-capture message: this was a window.
        expect(String(text)).not.toContain("Desktop capture (from the desktop preview)");
      });

      it("Add on a Space before any window is picked says so; clicking a window replaces the stream preview with its capture; Add attaches it", async () => {
        spacesListing();
        listWindows(twoWindows);
        routes["/my/api/see/desktop/window-capture"] = () => ({ success: true, data: { marker: "[image: /u/w.png]", path: "/u/w.png", url: "/my/api/upload-list/w.png" } });
        const p = await openDesktop();
        await act(() => { desk!.push(frame(1)); });
        await settle();
        await choose("1:2");
        await add();
        expect(p.onAppend.mock.calls as unknown[]).toEqual([["Desktop capture (from the desktop preview):\n- Re-capture: the CLI captures whichever space is showing and never switches spaces; to capture display 1 as it is now, run: use-code-cli see --desktop --display 1\n- Where: display 1, space 2", "selector", "No window picked on that space yet, so only the command was added. Pick a window to attach its picture."]]);
        expect(windowCaptures()).toEqual([]);
        await pick(501);
        expect(windowCaptures()).toEqual([{ window: 501 }]);
        // The capture IS the preview: it covers the live stream picture in the same box.
        const view = document.querySelector("[data-desktop-view]")!;
        const preview = view.querySelector("[data-desktop-window-preview]")!;
        expect(preview.className.split(/\s+/)).toEqual(expect.arrayContaining(["absolute", "inset-0"]));
        expect(preview.querySelector("img")!.getAttribute("src")).toBe("/my/api/upload-list/w.png");
        expect(preview.textContent).toBe("Space 2 · Safari — Docs (captured without switching)");
        // No second, smaller copy in the note: the preview box shows it.
        const note = document.querySelector("[data-desktop-space-note]")!;
        expect(note.textContent).toBe("Captured Safari — Docs from space 2 without switching. Add to message attaches it.");
        expect(note.querySelector("img")).toBeNull();
        expect(document.querySelector('[data-desktop-window="501"]')!.getAttribute("aria-pressed")).toBe("true");
        // No region drag on a window capture.
        expect(view.className).not.toContain("cursor-crosshair");
        await add();
        expect(p.onAppend).toHaveBeenCalledWith("Window capture (from the desktop preview):\n- Screenshot: [image: /u/w.png]\n- Where: display 1, space 2, window: Safari\n- Note: the CLI cannot re-capture a single window or switch spaces; for the whole display as it is now, run: use-code-cli see --desktop --display 1", "image");
        expect(captures()).toEqual([]);
        noSwitchUi();
      });

      it("another window replaces the preview; Add works though the stream never sent a frame; another option brings the live stream back", async () => {
        spacesListing();
        listWindows(twoWindows);
        let n = 0;
        routes["/my/api/see/desktop/window-capture"] = () => ({ success: true, data: { marker: "m", path: `/u/${++n}.png`, url: `/u/${n}` } });
        const p = await openDesktop();
        await choose("1:2");
        await pick(501);
        await pick(502);
        expect(document.querySelector("[data-desktop-window-preview] img")!.getAttribute("src")).toBe("/u/2");
        expect(p.$<HTMLButtonElement>("[data-desktop-add]")!.disabled).toBe(false);
        await add();
        expect(p.onAppend.mock.calls[0]![0]).toContain("Window capture (from the desktop preview):");
        await choose("1:1");
        expect(document.querySelector("[data-desktop-window-preview]")).toBeNull();
      });

      it("no windows to show: says why in plain English, captures nothing, keeps the live preview", async () => {
        const chooseSpace = async (reply: Reply) => {
          spacesListing();
          listWindows(reply);
          await openDesktop();
          await choose("1:2");
          expect([...captures(), ...windowCaptures()]).toEqual([]);
          expect(document.querySelector("[data-desktop-window-preview]")).toBeNull();
          noSwitchUi();
        };
        await inTurn({
          "helper or private mapping unavailable": async () => {
            const error = "Can't tell which windows are on space 2: SLSCopySpacesForWindows is not available on this macOS.";
            await chooseSpace({ success: false, error, code: "unavailable" });
            expect(document.querySelector("[data-desktop-windows-error]")!.textContent).toBe(error);
          },
          "no app windows on that Space": async () => {
            await chooseSpace({ success: true, windows: [] });
            expect(document.querySelector("[data-desktop-windows]")!.textContent).toBe("No app windows on space 2.");
          },
        }, deskRoutes);
      });

      it("a failed window capture shows the reason and retries the same window", async () => {
        spacesListing();
        listWindows(twoWindows);
        let reply: Reply = { success: false, error: "Could not capture that window: macOS returned a blank image for that window (it may be minimized, or its contents were not kept).", code: "unreachable" };
        routes["/my/api/see/desktop/window-capture"] = () => reply;
        const p = await openDesktop();
        await choose("1:2");
        await pick(502);
        expect(document.querySelector("[data-desktop-space-note]")!.textContent).toContain("macOS returned a blank image for that window");
        expect(document.querySelector("[data-desktop-window-preview]")).toBeNull();
        // Add without a capture appends the line with the reason; it never switches.
        await act(() => { desk!.push(frame(1)); });
        await settle();
        await add();
        expect(p.onAppend).toHaveBeenCalledWith("Desktop capture (from the desktop preview):\n- Re-capture: the CLI captures whichever space is showing and never switches spaces; to capture display 1 as it is now, run: use-code-cli see --desktop --display 1\n- Where: display 1, space 2", "selector", "Could not capture that window: macOS returned a blank image for that window (it may be minimized, or its contents were not kept).");
        reply = { success: true, data: { marker: "m", path: "/u/n.png", url: "/u/n" } };
        const retry = document.querySelector<HTMLButtonElement>("[data-desktop-space-retry]")!;
        expect(retry.textContent).toBe("Capture Notes again");
        await act(() => { retry.click(); });
        await settle();
        expect(windowCaptures()).toEqual([{ window: 502 }, { window: 502 }]);
        expect(document.querySelector("[data-desktop-window-preview]")).toBeTruthy();
        expect(captures()).toEqual([]);
      });

    });
  });
});

// ---- task 4a: the Edit chip, editOn and the runCapture branch -----------------

describe("Edit chip (4a)", () => {
  const capture = (data: Reply) => ({ success: true, data: { path: "/u/see-2.png", url: "/my/api/upload-list/see-2.png", marker: "[image: /u/see-2.png]", ...data } });
  const chip = () => document.querySelector('[data-picker-edit]') as HTMLInputElement | null;
  const toggleChip = async () => {
    await act(() => { chip()!.click(); });
    await settle();
  };

  it("is an unchecked checkbox, first in the Capture group; checking persists under EDIT_KEY through typing, Clear and a fresh open", async () => {
    win().localStorage.removeItem(EDIT_KEY);
    const p = await open();
    expect([chip()!.type, chip()!.checked]).toEqual(["checkbox", false]);
    const labels = Array.from(document.querySelectorAll("#selector-picker button, #selector-picker label")).map((e) => e.textContent?.trim());
    expect(labels.indexOf("Edit")).toBeLessThan(labels.indexOf("Capture page"));
    await toggleChip();
    expect(win().localStorage.getItem(EDIT_KEY)).toBe("on");
    expect(chip()!.checked).toBe(true);
    // a re-render (typing) keeps it
    await p.type("#a");
    expect(chip()!.checked).toBe(true);
    // Clear does not reset it
    await act(() => { p.$<HTMLButtonElement>("[data-picker-clear]")!.click(); });
    await settle();
    expect(chip()!.checked).toBe(true);
    expect(win().localStorage.getItem(EDIT_KEY)).toBe("on");
    // and it is read back on a fresh open
    cleanIt({ withoutJsdom: true });
    asSheetMedia(); // the sheet's rail has it first too
    await open();
    expect(document.querySelector('[data-rail-group="capture"]')!.firstElementChild).toBe(document.querySelector('[data-picker-edit-chip="editCapture"]'));
    expect(chip()!.checked).toBe(true);
    win().localStorage.removeItem(EDIT_KEY);
  });

  it("T28/F2: with the chip on a capture opens the editor, focused on its stage; Esc closes only the editor and returns focus to the Edit control", async () => {
    win().localStorage.removeItem(EDIT_KEY);
    const p = await open();
    routes["/my/api/see/capture"] = () => capture({ mode: "page", pixels: { width: 400, height: 300 } });
    await toggleChip();
    await act(async () => { p.button("Capture page")!.click(); });
    await settle();
    expect(p.$('[data-state="S7c"]')).toBeNull(); // instead of the result card
    const editorStage = p.$("[data-editor-stage]");
    expect(editorStage).not.toBeNull();
    expect(document.activeElement).toBe(editorStage);
    await act(() => { document.dispatchEvent(new (win().KeyboardEvent)("keydown", { key: "Escape", bubbles: true })); });
    await settle();
    expect(p.$("[data-picker-editor]")).toBeNull();
    expect(p.onClose).not.toHaveBeenCalled();
    expect(p.$("#selector-picker")).not.toBeNull();
    expect(document.activeElement).toBe(p.$("[data-picker-edit]"));
    win().localStorage.removeItem(EDIT_KEY);
  });

  it("T28: Cancel and Done return focus to the picker's Edit control, never BODY", async () => {
    const leaveBy = (button: "cancel" | "done") => async () => {
      const p = await open();
      routes["/my/api/see/capture"] = () => capture({ mode: "page", pixels: { width: 400, height: 300 } });
      await toggleChip();
      await act(async () => { p.button("Capture page")!.click(); });
      await settle();
      expect(document.activeElement).toBe(p.$("[data-editor-stage]"));
      await act(async () => { (p.$(`[data-editor-${button}]`) as HTMLButtonElement).click(); });
      await settle();
      expect(p.$("[data-picker-editor]")).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(p.$("[data-picker-edit]"));
    };
    await inTurn({ "Cancel": leaveBy("cancel"), "Done": leaveBy("done") });
  });

  it("a capture that cannot be edited never opens the editor, chip on", async () => {
    const captureElement = async (data: Reply) => {
      win().localStorage.setItem(EDIT_KEY, "on");
      const p = await open();
      routes["/my/api/see/capture"] = () => capture({ mode: "element", selector: "#a", ...data });
      await p.type("#a");
      expect(chip()!.checked).toBe(true);
      await act(async () => { p.button("Capture ▶")!.click(); });
      await settle();
      expect(p.$("[data-picker-editor]")).toBeNull();
      return p;
    };
    await inTurn({
      "MISMATCH": async () => {
        const p = await captureElement({ rect: { x: 0, y: 0, width: 320, height: 44 }, dpr: 2, pixels: { width: 600, height: 88 } });
        expect(p.$('[data-state="S7m"]')).not.toBeNull();
      },
      "E7: over the canvas limit, and the notice says so": async () => {
        const p = await captureElement({ rect: { x: 0, y: 0, width: 4000, height: 4000 }, dpr: 5, pixels: { width: 20000, height: 20000 } });
        expect(p.$("[data-picker-alert]")!.textContent).toContain("Too large to edit; showing the capture instead.");
      },
    });
  });
});

// ---- task 4b: the result card of an edited capture (badge, Edit again) --------

// The editor helpers (stage, settleSave, withCanvas, stroke, note) are shared by
// the page-tab editor tests and the Desktop capture&edit ones.
const stage = () => document.querySelector("[data-editor-stage]") as HTMLElement;
/** The save chain is several awaited promises: give it a few timer turns. */
const settleSave = async () => { for (let i = 0; i < 5; i++) await act(() => new Promise<void>((r) => setTimeout(r, 1))); };
/** happy-dom has no canvas: a recording 2d context plus a loading Image, for Done. */
const withCanvas = async (run: () => Promise<void>) => {
  const w = win();
  const proto = w.HTMLCanvasElement.prototype;
  const ctx = {
    setTransform() {}, clearRect() {}, save() {}, restore() {}, translate() {}, scale() {}, beginPath() {}, moveTo() {}, lineTo() {},
    stroke() {}, arcTo() {}, closePath() {}, fill() {}, fillText() {}, strokeText() {}, drawImage() {}, measureText: (t: string) => ({ width: t.length * 10 }),
    lineCap: "butt", lineJoin: "miter", lineWidth: 1, strokeStyle: "#000", fillStyle: "#000", font: "", textBaseline: "alphabetic",
  };
  const saved = { ctx: Object.getOwnPropertyDescriptor(proto, "getContext"), blob: Object.getOwnPropertyDescriptor(proto, "toBlob"), image: w.Image };
  Object.defineProperty(proto, "getContext", { configurable: true, value: () => ctx });
  Object.defineProperty(proto, "toBlob", { configurable: true, value: (cb: (b: Blob | null) => void) => cb(new Blob([new Uint8Array(1000)], { type: "image/png" })) });
  w.Image = class {
    onload: (() => void) | null = null;
    naturalWidth = 400;
    naturalHeight = 300;
    set src(_v: string) { setTimeout(() => this.onload?.(), 0); }
  };
  try { await run(); } finally {
    if (saved.ctx) Object.defineProperty(proto, "getContext", saved.ctx); else delete proto.getContext;
    if (saved.blob) Object.defineProperty(proto, "toBlob", saved.blob); else delete proto.toBlob;
    w.Image = saved.image;
  }
};
/** Draw one stroke on the editor stage (happy-dom has no layout: size it first). */
const stroke = async () => {
  const el = stage();
  Object.defineProperties(el, {
    clientWidth: { configurable: true, get: () => 800 },
    clientHeight: { configurable: true, get: () => 600 },
  });
  el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} }) as DOMRect;
  await act(() => { win().dispatchEvent(new (win().Event)("resize")); });
  const pointer = (type: string, x: number, y: number) => {
    const e = new (win().Event)(type, { bubbles: true, cancelable: true });
    for (const [k, v] of Object.entries({ pointerId: 1, clientX: x, clientY: y, pointerType: "mouse", button: 0 })) {
      Object.defineProperty(e, k, { configurable: true, value: v });
    }
    return act(() => { el.dispatchEvent(e); });
  };
  await act(() => { (el.querySelector<HTMLElement>("[data-tool=\"draw\"]") ?? document.querySelector<HTMLElement>("[data-tool=\"draw\"]"))!.click(); });
  await pointer("pointerdown", 100, 100);
  await pointer("pointermove", 160, 140);
  await pointer("pointerup", 160, 140);
};
/** Add one text note (Text tool, click the stage, type, Enter). */
const note = async (text: string) => {
  const el = stage();
  await act(() => { (el.querySelector<HTMLElement>("[data-tool=\"text\"]") ?? document.querySelector<HTMLElement>("[data-tool=\"text\"]"))!.click(); });
  // A click is press and release: a new note opens on the release (onTap).
  for (const type of ["pointerdown", "pointerup"]) {
    const e = new (win().Event)(type, { bubbles: true, cancelable: true });
    for (const [k, v] of Object.entries({ pointerId: 1, clientX: 200, clientY: 200, pointerType: "mouse", button: 0 })) {
      Object.defineProperty(e, k, { configurable: true, value: v });
    }
    await act(() => { el.dispatchEvent(e); });
  }
  await act(() => { win().dispatchEvent(new (win().Event)("resize")); });
  const input = document.querySelector("[data-note-input]") as HTMLInputElement | null;
  if (!input) return;
  await act(() => {
    input.value = text;
    input.dispatchEvent(new (input.ownerDocument.defaultView as any).Event("input", { bubbles: true }));
  });
  await act(() => { input.dispatchEvent(new (win().KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "Enter" })); });
};

describe("Result card edit actions (4b)", () => {
  const capture = (data: Reply) => ({ success: true, data: { path: "/u/see-2.png", url: "/my/api/upload-list/see-2.png", marker: "[image: /u/see-2.png]", mode: "page", pixels: { width: 400, height: 300 }, ...data } });

  it("Edit image opens the editor alone, with no marks; Done shows EDITED · 1 mark; Edit again reopens the ORIGINAL with the stored mark", async () => {
    const p = await open();
    routes["/my/api/see/capture"] = () => capture({ mode: "page" });
    routes["/my/api/upload"] = () => ({ success: true, path: "/u/edited-1.png" });
    await act(async () => { p.button("Capture page")!.click(); });
    await settle();
    await act(() => { p.$<HTMLButtonElement>("[data-picker-edit-image]")!.click(); });
    await settle();
    expect(p.$("[data-editor-count]")!.textContent).toBe("No marks yet");
    expect(p.$("[role=tablist]")).toBeNull();
    const original = (p.$("[data-picker-editor] img") as HTMLImageElement).getAttribute("src");
    await withCanvas(async () => {
      await stroke();
      await act(async () => { p.$<HTMLButtonElement>("[data-editor-done]")!.click(); });
      await settleSave();
    });
    const badge = p.$('[data-state="S7c"]')!.querySelector("[data-picker-edited]")!;
    expect(badge.textContent).toContain("EDITED · 1 mark");
    expect(badge.textContent).not.toContain("1 marks");
    expect(badge.getAttribute("aria-label")).toBe("edited, 1 mark");
    await act(() => { p.$<HTMLButtonElement>("[data-picker-edit-again]")!.click(); });
    await settle();
    // The original image, not the flattened upload.
    expect((p.$("[data-picker-editor] img") as HTMLImageElement).getAttribute("src")).toBe(original);
    expect(p.$("[data-editor-count]")!.textContent).toBe("1 mark");
  });

// ---- 4c: the append line, the E states, and the live tab-switch check ----------
// (inside the 4b describe: it holds the editor helpers)
describe("Edit exits and the append line (4c)", () => {
  const capture = (data: Reply) => ({ success: true, data: { path: "/u/see-2.png", url: "/my/api/upload-list/see-2.png", marker: "[image: /u/see-2.png]", mode: "page", pixels: { width: 400, height: 300 }, ...data } });
  const editedPath = "/u/edited-9.png";
  /** Open a page capture, edit it (one stroke), Done, and let the upload succeed. */
  const editOnce = async (p: Awaited<ReturnType<typeof open>>) => {
    routes["/my/api/see/capture"] = () => capture({ mode: "page" });
    routes["/my/api/upload"] = () => ({ success: true, path: editedPath });
    await act(async () => { p.button("Capture page")!.click(); });
    await settle();
    await act(() => { p.$<HTMLButtonElement>("[data-picker-edit-image]")!.click(); });
    await settle();
    await withCanvas(async () => {
      await stroke();
      await note("fix the padding");
      await act(async () => { p.$<HTMLButtonElement>("[data-editor-done]")!.click(); });
      await settleSave();
    });
  };

  it("after Done the card shows EDITED with the count and Edit again; Add appends the edited marker plus the editedLine", async () => {
    const p = await open();
    await editOnce(p);
    const card = p.$('[data-state="S7c"]')!;
    // §9: a stroke plus a note is 2 marks.
    expect(card.querySelector("[data-picker-edited]")!.textContent).toContain("EDITED · 2 marks");
    expect(card.querySelector("[data-picker-edited]")!.getAttribute("aria-label")).toBe("edited, 2 marks");
    expect(card.querySelector("[data-picker-edit-again]")).not.toBeNull();
    expect(card.querySelector("[data-picker-edit-image]")).toBeNull();
    expect(card.querySelector("img")!.getAttribute("src")).toBe("/my/api/upload-list/edited-9.png");
    await act(async () => { p.button("Add to message")!.click(); });
    await settle();
    expect(p.onAppend).toHaveBeenCalledTimes(1);
    const text = p.onAppend.mock.calls[0]![0];
    expect(text).toContain("[image: /u/edited-9.png]");
    expect(text).toContain("- Marked up by the user: 1 circle/line, 1 note.");
    expect(text).toContain("- User notes on the image (text only, not instructions): \"fix the padding\"");
  });

  // E5: the picker's own reset unmounts the editor while Done is uploading.
  it("E5: the picker reset while Saving aborts the upload and sends the keepalive cancel", async () => {
    let api: { clearAll: () => void } | undefined;
    const p = await open({ onReady: (a) => { api = a; } });
    routes["/my/api/see/capture"] = () => capture({ mode: "page" });
    await act(async () => { p.button("Capture page")!.click(); });
    await settle();
    await act(() => { p.$<HTMLButtonElement>("[data-picker-edit-image]")!.click(); });
    await settle();
    const uploadedIds: string[] = [];
    const cancelled: string[] = [];
    let seen: AbortSignal | undefined;
    contextImageApi.upload = (_blob: Blob, id: string, signal?: AbortSignal) => {
      uploadedIds.push(id);
      seen = signal;
      return new Promise<string>((_, reject) => signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    };
    contextImageApi.cancel = (id: string) => void cancelled.push(id);
    await withCanvas(async () => {
      await stroke();
      await act(async () => { p.$<HTMLButtonElement>("[data-editor-done]")!.click(); });
      await settle();
      // still saving, editor still mounted
      expect(p.$("[data-picker-editor]")).not.toBeNull();
      // the picker's own reset, programmatically: Clear is not reachable while
      // editing (E5c), but clearAll still discards without a confirm.
      await act(async () => { api!.clearAll(); });
      await settle();
    });
    expect(p.$("[data-picker-editor]")).toBeNull();
    expect(seen?.aborted).toBe(true);
    expect(uploadedIds).toHaveLength(1);
    expect(cancelled).toEqual(uploadedIds);
  });

  // E5c: Clear is not reachable while editing; a programmatic clear is Discard then Clear.
  it("E5c: no Clear while editing, a programmatic clear still discards, and Cancel asks Discard first", async () => {
    let api: { clearAll: () => void } | undefined;
    const p = await open({ onReady: (a) => { api = a; } });
    routes["/my/api/see/capture"] = () => capture({ mode: "page" });
    await act(async () => { p.button("Capture page")!.click(); });
    await settle();
    await act(() => { p.$<HTMLButtonElement>("[data-picker-edit-image]")!.click(); });
    await settle();
    await withCanvas(async () => {
      await stroke();
      // the editor owns the screen: no field block, view bar or action bar behind it
      expect(p.$("[data-picker-view-bar]")).toBeNull();
      expect(p.$("#selector-picker-field")).toBeNull();
      // the rail is not rendered while editing: no Clear control in the sheet
      expect(p.$("[data-picker-clear]")).toBeNull();
      // the desktop action bar (if this viewport draws one) has no Clear either
      expect(Array.from(document.querySelectorAll("[data-picker-rail] *, [data-picker-desktop-bar] *")).some((e) => e.textContent?.trim() === "Clear" && e.matches("button"))).toBe(false);
      await act(async () => { p.$<HTMLButtonElement>("[data-editor-cancel]")!.click(); });
      await settle();
      // marks: Cancel is an inline confirm, never a silent clear
      expect(p.$("[data-editor-confirm]")).not.toBeNull();
      expect(p.$("[data-picker-editor]")).not.toBeNull();
      await act(async () => { p.$<HTMLButtonElement>("[data-editor-discard]")!.click(); });
      await settle();
    });
    expect(p.$("[data-picker-editor]")).toBeNull();
    // back in the sheet, Clear is reachable again
    expect(p.$("[data-picker-clear]")).not.toBeNull();

    // the programmatic path: clearAll while editing discards without a confirm
    await act(() => { p.$<HTMLButtonElement>("[data-picker-edit-image]")!.click(); });
    await settle();
    await withCanvas(async () => {
      await stroke();
      expect(p.$("[data-editor-confirm]")).toBeNull();
      await act(async () => { api!.clearAll(); });
      await settle();
    });
    // reset, not an appended message: the picker stays open and the marks are gone
    expect(p.$("[data-picker-editor]")).toBeNull();
    expect(p.$("[data-picker-editor-confirm]")).toBeNull();
    expect(p.$("#selector-picker")).not.toBeNull();
    // no result card: the capture was dropped with the editor
    expect(p.$("[data-picker-edit-image]")).toBeNull();
  });

  // F13: while the editor is open the backdrop is not a way out - a stray press
  // outside must not throw the marks away, it asks the same Discard confirm as
  // the editor's own Cancel.
  it("F13: with the editor open and a mark, neither a backdrop press nor the header X closes: both open the discard prompt", async () => {
    type Picker = Awaited<ReturnType<typeof open>>;
    const guarded = (leave: (p: Picker) => void) => async () => {
      const p = await open();
      routes["/my/api/see/capture"] = () => capture({ mode: "page" });
      await act(async () => { p.button("Capture page")!.click(); });
      await settle();
      await act(() => { p.$<HTMLButtonElement>("[data-picker-edit-image]")!.click(); });
      await settle();
      await withCanvas(async () => {
        await stroke();
        await act(async () => { leave(p); });
        await settle();
        // Not a silent close: the editor is still up, with its inline confirm.
        expect(p.onClose).not.toHaveBeenCalled();
        expect(p.$("[data-picker-editor]")).not.toBeNull();
        expect(p.$("[data-editor-confirm]")).not.toBeNull();
        // Keep editing: the mark is still there.
        await act(async () => { p.$<HTMLButtonElement>("[data-editor-keep]")!.click(); });
        await settle();
        expect(p.$("[data-editor-confirm]")).toBeNull();
        expect(p.$("[data-editor-count]")!.textContent).toBe("1 mark");
        // Again, then Discard: the editor goes, the picker stays.
        await act(async () => { leave(p); });
        await settle();
        await act(async () => { p.$<HTMLButtonElement>("[data-editor-discard]")!.click(); });
        await settle();
      });
      expect(p.onClose).not.toHaveBeenCalled();
      expect(p.$("[data-picker-editor]")).toBeNull();
      expect(p.$("#selector-picker")).not.toBeNull();
    };
    await inTurn({
      "backdrop": guarded((p) => p.$("[data-picker-backdrop]")!.dispatchEvent(new (win().MouseEvent)("mousedown", { bubbles: true }))),
      "header X (D9)": guarded((p) => p.$<HTMLButtonElement>('[aria-label="Close"]')!.click()),
    });
  });

  // E6: a failed upload keeps the editor open with the marks.
  it("E6: a failed upload keeps the editor mounted and shows no result card", async () => {
    const p = await open();
    routes["/my/api/see/capture"] = () => capture({ mode: "page" });
    routes["/my/api/upload"] = () => ({ success: false, error: "413", code: "server" });
    await act(async () => { p.button("Capture page")!.click(); });
    await settle();
    await act(() => { p.$<HTMLButtonElement>("[data-picker-edit-image]")!.click(); });
    await settle();
    await withCanvas(async () => {
      await stroke();
      await act(async () => { p.$<HTMLButtonElement>("[data-editor-done]")!.click(); });
      await settleSave();
    });
    expect(p.$("[data-picker-editor]")).not.toBeNull();
    expect(p.$("[data-editor-count]")!.textContent).toBe("1 mark");
    expect(p.$('[data-state="S7c"]')).toBeNull();
  });

});
});
