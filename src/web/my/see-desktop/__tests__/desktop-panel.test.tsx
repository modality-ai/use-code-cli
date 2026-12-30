import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import { decodePayload, renderToPayload, type ClientRegistry } from "../../../../lib/web/server-tree";
import { desktopCaptureSupported } from "../../../../lib/desktop-capture";
import { MainColumn } from "../../addon/MainColumn";
import { RightColumn } from "../../addon/RightColumn";
import { DesktopPanel } from "../DesktopPanel.client";
import { DesktopCrumb } from "../DesktopCrumb.client";
import SeeDesktopPage from "../page";
import { named } from "../../../../lib/__tests__/named-cases";

const win = () => (globalThis as any).window ?? globalThis;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });

/** A controllable desktop SSE body: the test decides when a frame, heartbeat or error arrives. */
type DeskStream = { push: (payload: unknown) => void; cancelled: boolean };
let streams: DeskStream[];
let urls: string[];
/** Whether the privacy note was already in the DOM when each stream was requested. */
let noteAtFetch: boolean[];
let reply: (() => Response) | null;
let originalFetch: typeof fetch;
const encoder = new TextEncoder();

function streamResponse(signal?: AbortSignal | null): Response {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream: DeskStream = {
    push: (payload) => controller?.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)),
    cancelled: false,
  };
  const body = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel() { controller = null; stream.cancelled = true; },
  });
  signal?.addEventListener("abort", () => { stream.cancelled = true; controller = null; });
  streams.push(stream);
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

beforeEach(() => {
  streams = [];
  urls = [];
  noteAtFetch = [];
  reply = null;
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!String(url).includes("/my/api/see/desktop/stream")) return originalFetch(url as any, init);
    urls.push(String(url));
    noteAtFetch.push(document.querySelector("[data-desktop-privacy]") !== null);
    return reply ? reply() : streamResponse(init?.signal);
  }) as typeof fetch;
});
afterEach(() => {
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
});

const geometry = { region: { x: 0, y: 0, width: 1512, height: 982 }, pixels: { w: 1280, h: 800 } };
const frame = (seq = 1) => ({ seq, ts: 400, mime: "image/jpeg", data: "AAAA", ...geometry });
const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector(s) as T | null;
const status = () => $("[data-desktop-status]")?.textContent ?? "";
const toggle = () => $<HTMLButtonElement>("[data-desktop-toggle]")!;
const last = () => streams[streams.length - 1]!;
const push = async (payload: unknown) => {
  await act(() => { last().push(payload); });
  await settle();
};

/** The panel inside the real right column, as the page renders it. */
async function mount(props: React.ComponentProps<typeof DesktopPanel> = {}) {
  render(
    <RightColumn title="Desktop">
      <DesktopPanel {...props} />
    </RightColumn>,
  );
  await settle();
}

/** Between two cases of one test. */
const fresh = () => {
  cleanIt({ withoutJsdom: true });
  streams = [];
  urls = [];
  noteAtFetch = [];
  reply = null;
};
describe("See Desktop panel (Phase E)", () => {
  it("the privacy note is on screen before the stream opens and before any frame", async () => {
    await mount();
    expect($("[data-desktop-privacy]")!.getAttribute("role")).toBe("note");
    expect($("[data-desktop-privacy]")!.textContent).toContain("Desktop capture saves everything on screen to uploads. macOS only; needs Screen Recording.");
    expect(noteAtFetch).toEqual([true]);
    expect($("[data-desktop-frame]")).toBeNull();
    expect(status()).toBe("Starting desktop capture…");
  });

  it("live, heartbeat, stopped, then Start again: the four states and their copy", async () => {
    await mount();
    await push(frame(1));
    const img = $<HTMLImageElement>("[data-desktop-frame]")!;
    expect(img.src).toBe("data:image/jpeg;base64,AAAA");
    expect(img.className).toContain("object-contain");
    expect($("[data-desktop-view]")!.className).toContain("aspect-[16/10]");
    expect(status()).toBe("live · seq 1");
    expect($("[data-desktop-geometry]")!.textContent).toBe("1512×982 pt → 1280×800 px");
    await push({ seq: 1, ts: 1600, ...geometry });
    expect(status()).toBe("live · seq 1 · no change");
    expect($("[data-desktop-frame]")).toBe(img);

    await act(() => { toggle().click(); });
    await settle();
    expect(toggle().textContent).toBe("Start");
    expect(status()).toBe("Stopped · last frame seq 1");
    expect($("[data-desktop-stopped]")!.textContent).toBe("Stopped · last frame seq 1");
    expect($("[data-desktop-frame]")).toBeTruthy();
    expect(streams[0]!.cancelled).toBe(true);

    await act(() => { toggle().click(); });
    await settle();
    expect(streams).toHaveLength(2);
    expect(toggle().textContent).toBe("Stop");
    expect(status()).toBe("Starting desktop capture…");
    expect($<HTMLElement>("[data-desktop-live]")!.textContent).toBe("Starting desktop capture…");
  });

  it("a failure or an unsupported platform says why and never retries", async () => {
    await named("an error event shows the error with the permission hint, ends the stream, and does not retry", async () => {
      await mount();
      await push({ error: "screencapture failed (exit 1)" });
      const box = $("[data-error-state]")!;
      expect(box.textContent).toContain("Desktop capture failed.");
      expect(box.textContent).toContain("screencapture failed (exit 1)");
      expect(box.textContent).toContain("Screen Recording");
      expect(status()).toBe("Desktop capture failed.");
      expect(streams[0]!.cancelled).toBe(true);
      expect(toggle().textContent).toBe("Start");
      await settle();
      expect(streams).toHaveLength(1);
    });
    fresh();
    await named("non-macOS (server verdict): the 501 copy and macOS only, never a connection, no spinner", async () => {
      await mount({ supported: false });
      const box = $("[data-desktop-unsupported]")!;
      expect(box.textContent).toContain("Desktop capture is macOS only.");
      expect(box.textContent).toContain("macOS only");
      expect(urls).toEqual([]);
      expect($('[data-state="V1"]')).toBeNull();
      expect($("[data-desktop-toggle]")).toBeNull();
      // The panel and its privacy note stay visible.
      expect($("[data-desktop-panel]")).toBeTruthy();
      expect($("[data-desktop-privacy]")).toBeTruthy();
    });
    fresh();
    await named("a 501 from the route lands in the same state after one request, with no retry", async () => {
      reply = () => new Response("", { status: 501 });
      await mount();
      expect($("[data-desktop-unsupported]")!.textContent).toContain("Desktop capture is macOS only.");
      await settle();
      expect(urls).toHaveLength(1);
      expect($('[data-state="V1"]')).toBeNull();
    });
  });

  it("out of sight closes the stream, back in sight reopens it, unless the user stopped it", async () => {
    await named("collapsing the right column to its rail closes the stream; expanding reopens it", async () => {
      await mount();
      await push(frame(1));
      // The column's own <label for> controls: the same click a user makes.
      const label = (name: string) => $<HTMLLabelElement>(`label[aria-label="${name}"]`)!;
      const checkbox = $<HTMLInputElement>("#addon-aside-toggle")!;
      await act(() => { label("Collapse right panel").click(); });
      await settle();
      expect(checkbox.checked).toBe(true);
      expect(streams[0]!.cancelled).toBe(true);
      expect(streams).toHaveLength(1);
      await act(() => { label("Expand right panel").click(); });
      await settle();
      expect(checkbox.checked).toBe(false);
      expect(streams).toHaveLength(2);
      expect(streams[1]!.cancelled).toBe(false);
    });
    fresh();
    await named("a stopped panel stays stopped across collapse and expand (Stop is the user's intent)", async () => {
      await mount();
      await act(() => { toggle().click(); });
      await settle();
      const checkbox = $<HTMLInputElement>("#addon-aside-toggle")!;
      await act(() => { checkbox.click(); });
      await settle();
      await act(() => { checkbox.click(); });
      await settle();
      expect(streams).toHaveLength(1);
      expect(toggle().textContent).toBe("Start");
    });
    fresh();
    await named("scrolled out of view (IntersectionObserver) closes the stream; back in view reopens it", async () => {
      const original = (globalThis as any).IntersectionObserver;
      let notify: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
      (globalThis as any).IntersectionObserver = win().IntersectionObserver = class {
        constructor(cb: (entries: { isIntersecting: boolean }[]) => void) { notify = cb; }
        observe() {}
        disconnect() {}
      };
      try {
        await mount();
        expect(streams).toHaveLength(1);
        await act(() => { notify!([{ isIntersecting: false }]); });
        await settle();
        expect(streams[0]!.cancelled).toBe(true);
        await act(() => { notify!([{ isIntersecting: true }]); });
        await settle();
        expect(streams).toHaveLength(2);
      } finally {
        (globalThis as any).IntersectionObserver = win().IntersectionObserver = original;
      }
    });
  });

  it("the Region field restarts the stream with ?region=; a bad value is refused with the route's rule", async () => {
    await mount();
    await push(frame(1));
    const input = $<HTMLInputElement>("#see-desktop-region")!;
    const submit = async (value: string) => {
      const w = input.ownerDocument.defaultView as any;
      await act(() => {
        input.value = value;
        input.dispatchEvent(new w.Event("input", { bubbles: true }));
      });
      await act(() => { $("[data-desktop-region-form]")!.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })); });
      await settle();
    };
    await submit("0,0,0,10");
    expect($("#see-desktop-region-error")!.textContent).toBe("Region must be x,y,w,h in whole points with a non-zero size.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(streams).toHaveLength(1);

    await submit("10,20,300,200");
    expect(urls[1]).toBe("/my/api/see/desktop/stream?region=10,20,300,200");
    expect($("[data-desktop-region]")!.textContent).toBe("Region: 10,20 · 300×200");
    expect($("#see-desktop-region-error")).toBeNull();
    // The old picture is stale until the new region's first frame.
    expect($("[data-desktop-frame]")!.hasAttribute("data-stale")).toBe(true);
    await push({ ...frame(1), region: { x: 10, y: 20, width: 300, height: 200 } });
    expect($("[data-desktop-frame]")!.hasAttribute("data-stale")).toBe(false);

    await submit("");
    expect(urls[2]).toBe("/my/api/see/desktop/stream");
    expect($("[data-desktop-region]")!.textContent).toBe("Region: full screen");
  });
});

describe("/my/see-desktop page", () => {
  const REGISTRY: ClientRegistry = {
    "src/web/my/addon/MainColumn.tsx#MainColumn": MainColumn,
    "src/web/my/addon/RightColumn.tsx#RightColumn": RightColumn,
    "src/web/my/see-desktop/DesktopPanel.client.tsx#DesktopPanel": DesktopPanel,
    "src/web/my/see-desktop/DesktopCrumb.client.tsx#DesktopCrumb": DesktopCrumb,
  };

  it("puts the Desktop panel in the right column, titled by the Home · Desktop trail, with the server's platform verdict", async () => {
    const tree = await renderToPayload(<SeeDesktopPage params={{}} searchParams={{}} />, REGISTRY);
    expect(JSON.stringify(tree)).toContain(`"supported":${desktopCaptureSupported()}`);
    render(<>{decodePayload(tree, REGISTRY)}</>);
    await settle();
    const aside = $('aside[data-column="aside"]')!;
    expect(aside.querySelector("[data-aside-header]")!.textContent).toContain("Desktop");
    // The header's title is the breadcrumb (Phase 20 §2): Home · Desktop, Desktop a span.
    const nav = aside.querySelector('[data-aside-header] nav[aria-label="Breadcrumb"]')!;
    expect(nav).toBeTruthy();
    expect(nav.querySelector('a[href="/"]')!.textContent).toBe("Home");
    expect(nav.querySelector('span[aria-current="page"]')!.textContent).toBe("Desktop");
    expect(nav.querySelector("h1")).toBeNull();
    // Valid HTML: the nav (flow content) sits in a block wrapper, never inside a <span>.
    expect(nav.closest("span")).toBeNull();
    expect(nav.parentElement!.tagName).toBe("DIV");
    expect(aside.querySelector("[data-desktop-panel]")).toBeTruthy();
    // Three columns intact: main stays, the panel is not in it.
    expect($('main[data-column="main"]')!.querySelector("[data-desktop-panel]")).toBeNull();
  });
});
