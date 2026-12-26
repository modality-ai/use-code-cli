import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup, fireEvent } from "@testing-library/react";
import { render } from "reshow-unit";
import React from "react";
import AddonRoute from "./addon-route";
import { isolateDom } from "../../../../lib/testing/isolate-dom";

/**
 * Resizing the addon rails (use-addon-resize.ts, rendered through the route's
 * layout + page): it writes --sidebar-w (the page's own SideBarColumn, Phase
 * 21) / --addon-aside-w on :root, clamps
 * each rail, and remembers the widths in localStorage.
 *
 * The test DOM has no layout: window.innerWidth defaults to 0, and the
 * dividers only act from lg (1024px) up, so each case sets a desktop viewport.
 * localStorage is only exposed on window there (not as a global) - in a
 * browser they are the same object.
 */
isolateDom({ url: "http://localhost/my/addon" });

/**
 * The shell's width, stubbed. jsdom has no layout, so main is never measured
 * and the clamp uses its fallback: main fills the shell, so a rail may grow by
 * the shell's width minus main's minimum - 288 + 1006 - 320 = 974 for the
 * aside. clientWidth is 0 in jsdom, so the shell is stubbed for every case. It is done on the prototype
 * because the mount effect applies saved widths before a test could stub the
 * element it renders.
 */
const SHELL_W = 1006;
let proto: Record<string, unknown> | undefined;
let clientWidthDesc: PropertyDescriptor | undefined;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 1400, configurable: true, writable: true });
  // Some cases stub documentElement.clientWidth with defineProperty; delete it
  // so the next case starts from jsdom's real default instead of inheriting
  // 1400 from whichever test ran before it.
  delete (document.documentElement as unknown as Record<string, unknown>).clientWidth;
  // Captured here: the DOM globals only exist once the test DOM is set up.
  proto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
  clientWidthDesc = Object.getOwnPropertyDescriptor(proto, "clientWidth");
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get(this: Element): number {
      if (this.matches("[data-addon-shell]")) return SHELL_W;
      return (clientWidthDesc?.get as (() => number) | undefined)?.call(this) ?? 0;
    },
  });
});

afterEach(() => {
  cleanup();
  window.localStorage?.clear();
  // Both widths live on :root, which outlives each mounted tree.
  document.documentElement.style.removeProperty("--sidebar-w");
  document.documentElement.style.removeProperty("--addon-aside-w");
  if (!proto) return;
  if (clientWidthDesc) Object.defineProperty(proto, "clientWidth", clientWidthDesc);
  else delete proto.clientWidth;
  proto = undefined;
});

const mount = () => render(<AddonRoute />).container as HTMLElement;

// Both widths live on :root: body reserves both rails from there. "nav" is
// the left column now: the page's SideBarColumn and its own handle.
const widthOf = (_el: HTMLElement, rail: "nav" | "aside") =>
  document.documentElement.style.getPropertyValue(rail === "nav" ? "--sidebar-w" : "--addon-aside-w");
const handleSelector = (rail: "nav" | "aside") => (rail === "nav" ? "[data-sidebar-resize]" : '[data-resize="aside"]');

const drag = (el: HTMLElement, rail: "nav" | "aside", from: number, to: number) => {
  const divider = el.querySelector(handleSelector(rail))!;
  fireEvent.pointerDown(divider, { clientX: from, pointerId: 1 });
  fireEvent.pointerMove(window, { clientX: to });
  fireEvent.pointerUp(window, { clientX: to });
};

describe("AddonResizer", () => {
  it("widens the left column by dragging its handle", () => {
    const el = mount();
    drag(el, "nav", 112, 200);
    expect(widthOf(el, "nav")).toBe("200px");
  });

  it("resizes the aside with its divider (left edge: drag left widens)", () => {
    const el = mount();
    drag(el, "aside", 1100, 1000);
    expect(widthOf(el, "aside")).toBe("388px");
    drag(el, "aside", 1000, 1100);
    expect(widthOf(el, "aside")).toBe("288px");
  });

  it("stops the aside at the main column's minimum", () => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1400, configurable: true });
    const el = mount();
    // A huge drag stops where main would reach its minimum (fallback budget):
    // aside 288 + shell 1006 - main 320 = 974.
    drag(el, "aside", 1100, -5000);
    expect(widthOf(el, "aside")).toBe("974px");
  });

  it("keeps main usable when the nav is already wide", () => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1400, configurable: true });
    const el = mount();
    drag(el, "nav", 112, 5000);
    expect(widthOf(el, "nav")).toBe("360px");
    // Both rails share one budget rule; the stubbed shell does not narrow as
    // the nav grows, so the aside still gets the same fallback limit.
    drag(el, "aside", 1100, -5000);
    expect(widthOf(el, "aside")).toBe("974px");
  });

  it("enforces the minimum on main itself", () => {
    const el = mount();
    expect((el.querySelector("[data-column=main]") as HTMLElement).style.minWidth).toBe("320px");
  });

  it("clamps the nav to its min and max", () => {
    const el = mount();
    drag(el, "nav", 112, -500);
    expect(widthOf(el, "nav")).toBe("80px");
    drag(el, "nav", 112, 5000);
    expect(widthOf(el, "nav")).toBe("360px");
  });

  it("keeps the main column usable by limiting the rails together", () => {
    const el = mount();
    // 1400 wide: main needs 320, aside is 288, gaps 32 -> nav max is 760 there,
    // but the rail's own max (360) binds first.
    drag(el, "nav", 112, 5000);
    expect(widthOf(el, "nav")).toBe("360px");
    // A narrow viewport makes the main-column budget bind instead.
    Object.defineProperty(window, "innerWidth", { value: 900, configurable: true, writable: true });
    drag(el, "nav", 360, 5000);
    expect(Number.parseInt(widthOf(el, "nav"))).toBeLessThanOrEqual(360);
  });

  it("resizes with the keyboard and resets with Home", () => {
    const el = mount();
    const divider = el.querySelector(handleSelector("nav"))!;
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(widthOf(el, "nav")).toBe("120px");
    fireEvent.keyDown(divider, { key: "Home" });
    expect(widthOf(el, "nav")).toBe("112px");
  });

  it("maximized shows exactly ONE control - restore - and no collapse or rail toggle", () => {
    const el = mount();
    const header = () => el.querySelector("[data-aside-header]")!;
    // Normal: maximize + collapse.
    expect(header().querySelectorAll('[role="button"], button')).toHaveLength(2);
    fireEvent.click(el.querySelector<HTMLButtonElement>("[data-expand-aside]")!);
    const controls = [...header().querySelectorAll<HTMLElement>('[role="button"], button')];
    expect(controls).toHaveLength(1);
    expect(controls[0]!.getAttribute("aria-label")).toBe("Restore right panel width");
    expect(controls[0]!.hasAttribute("data-expand-aside")).toBe(true);
    expect(header().querySelector('label[for="addon-aside-toggle"]')).toBeNull();
    // The rail's reopen toggle is not reachable either.
    expect(el.querySelector("[data-aside-rail]")).toBeNull();
    // ...and it is the only thing that can be focused to change state.
    expect(el.querySelectorAll('label[for="addon-aside-toggle"]')).toHaveLength(0);
  });

  it("restore returns to the previous width and the normal two-button header", () => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1400, configurable: true });
    const el = mount();
    // The aside grows leftward: from 400 to 288 is +112 on a 288 base.
    drag(el, "aside", 400, 288);
    expect(widthOf(el, "aside")).toBe("400px");
    const button = el.querySelector<HTMLButtonElement>("[data-expand-aside]")!;
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(widthOf(el, "aside")).toBe("400px");
    expect([...el.querySelectorAll("[data-aside-header] [role=button], [data-aside-header] button")]).toHaveLength(2);
    expect(el.querySelector("[data-aside-rail]")).toBeTruthy();
  });

  it("refuses to enter maximize from the rail: collapsed and expanded never coexist", () => {
    const el = mount();
    const toggle = () => el.querySelector<HTMLInputElement>("#addon-aside-toggle")!;
    const button = () => el.querySelector<HTMLButtonElement>("[data-expand-aside]")!;
    fireEvent.click(toggle());
    expect(toggle().checked).toBe(true);
    // The maximize button lives in the (hidden) header; force the click anyway.
    fireEvent.click(button());
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector("[data-addon-shell]")!.hasAttribute("data-expanded")).toBe(false);
    expect(toggle().checked).toBe(true);
  });

  it("leaves maximize when the aside collapses, so main comes back", () => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1400, configurable: true });
    const el = mount();
    const button = el.querySelector<HTMLButtonElement>("[data-expand-aside]")!;
    fireEvent.click(button);
    fireEvent.click(el.querySelector<HTMLInputElement>("#addon-aside-toggle")!);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector<HTMLElement>("[data-column=main]")!.hidden).toBe(false);
    expect(widthOf(el, "aside")).toBe("");
  });

  it("expands the aside to the page with the button, then restores it", () => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1400, configurable: true });
    const el = mount();
    const button = el.querySelector<HTMLButtonElement>("[data-expand-aside]")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    // Maximize anchors the aside at the left column's edge in CSS (left:
    // --sidebar-edge, the column's width or its 44px rail; width: auto)
    // rather than measuring a width: the shell sits inside the page padding,
    // so its width left a blank strip beside the left column. The width
    // variable is untouched, so restore and main's reservation keep working.
    expect(el.querySelector("[data-addon-shell]")!.hasAttribute("data-expanded")).toBe(true);
    const aside = el.querySelector<HTMLElement>("[data-column=aside]")!;
    expect(aside.className).toContain("lg:group-data-expanded/shell:left-(--sidebar-edge)");
    expect(aside.className).not.toContain("--addon-nav-w");
    expect(aside.className).toContain("lg:group-data-expanded/shell:w-auto");
    expect(widthOf(el, "aside")).toBe("");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    // Main is covered, so it leaves the flow rather than poking out from under.
    expect(el.querySelector<HTMLElement>("[data-column=main]")!.hidden).toBe(true);
    fireEvent.click(button);
    expect(widthOf(el, "aside")).toBe("");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector<HTMLElement>("[data-column=main]")!.hidden).toBe(false);
  });

  it("remembers the widths across a remount", () => {
    const first = mount();
    drag(first, "nav", 112, 180);
    cleanup();
    const second = mount();
    expect(widthOf(second, "nav")).toBe("180px");
  });

  describe("collapsing the right column to a rail", () => {
    const toggleOf = (el: HTMLElement) =>
      el.querySelector<HTMLInputElement>('input#addon-aside-toggle')!;
    const labelsOf = (el: HTMLElement) =>
      [...el.querySelectorAll<HTMLLabelElement>('label[for="addon-aside-toggle"]')];
    const collapseOf = (el: HTMLElement) =>
      labelsOf(el).find((l) => l.getAttribute("aria-label") === "Collapse right panel")!;
    const reopenOf = (el: HTMLElement) =>
      labelsOf(el).find((l) => l.getAttribute("aria-label") === "Expand right panel")!;

    it("keeps both directions as labels for the one checkbox (no JS needed)", () => {
      const el = mount();
      const [collapse, reopen] = labelsOf(el);
      // Both are <label for> the same checkbox: the browser toggles it.
      expect(collapse?.htmlFor).toBe("addon-aside-toggle");
      expect(reopen?.htmlFor).toBe("addon-aside-toggle");
      // Each control draws an icon; the glyph text is gone.
      expect(collapse?.querySelector("svg")).toBeTruthy();
      expect(reopen?.querySelector("svg")).toBeTruthy();
      expect(collapse?.textContent).toBe("");
      expect(reopen?.textContent).toBe("");
      // The header (collapse) hides while collapsed, the rail shows instead.
      expect(el.querySelector("[data-aside-header]")?.className).toContain("peer-checked:hidden");
      expect(el.querySelector("[data-aside-rail]")?.className).toContain("peer-checked:flex");
      // The aside narrows to the 44px rail; it is never hidden.
      const aside = el.querySelector('[data-column="aside"]');
      expect(aside?.className).toContain("has-checked:lg:w-11");
      expect(aside?.className).not.toContain("peer-checked:hidden");
    });

    it("reopening restores the last width, not the default", () => {
      const el = mount();
      drag(el, "aside", 1100, 988); // 288 + 112 -> 400
      expect(widthOf(el, "aside")).toBe("400px");
      const toggle = toggleOf(el);
      // Collapse: the checkbox flips, the width variable is untouched.
      collapseOf(el).click();
      expect(toggle.checked).toBe(true);
      expect(widthOf(el, "aside")).toBe("400px");
      // Reopen: the same variable is already the last width.
      reopenOf(el).click();
      expect(toggle.checked).toBe(false);
      expect(widthOf(el, "aside")).toBe("400px");
    });

    it("makes both controls keyboard operable", () => {
      const el = mount();
      const toggle = toggleOf(el);
      const collapse = collapseOf(el);
      expect(collapse.tabIndex).toBe(0);
      expect(collapse.getAttribute("role")).toBe("button");
      fireEvent.keyDown(collapse, { key: "Enter" });
      expect(toggle.checked).toBe(true);
      const reopen = reopenOf(el);
      expect(reopen.tabIndex).toBe(0);
      fireEvent.keyDown(reopen, { key: " " });
      expect(toggle.checked).toBe(false);
    });

    it("wording and hit targets of the icon controls", () => {
      const el = mount();
      expect(collapseOf(el).getAttribute("title")).toBe("Collapse right panel");
      expect(collapseOf(el).getAttribute("aria-label")).toBe("Collapse right panel");
      expect(reopenOf(el).getAttribute("title")).toBe("Expand right panel");
      const expand = el.querySelector<HTMLButtonElement>("[data-expand-aside]")!;
      expect(expand.getAttribute("aria-label")).toBe("Expand right panel to full width");
      // h-6 (24px): the minimum hit target, for every icon control.
      for (const control of [collapseOf(el), reopenOf(el), expand]) {
        expect(control.className).toContain("h-6");
        expect(control.className).toContain("min-w-6");
      }
    });

    it("does not persist the collapsed state", () => {
      const el = mount();
      collapseOf(el).click();
      expect(JSON.parse(window.localStorage.getItem("addon-column-widths") ?? "{}")).not.toHaveProperty("collapsed");
      cleanup();
      // A remount starts expanded again: only widths are remembered.
      const second = mount();
      expect(toggleOf(second).checked).toBe(false);
    });
  });
});

// ---- T34: aria-valuemax is the reach the divider really has -----------------
// The test DOM has no layout, so the geometry is stubbed per case: the
// document's width, body's padding (each rail's reservation) and width, the
// app column #root (max 60rem) and main. The route is mounted inside #root, as
// on the real page. ResizeObserver does not fire here, so a layout change is
// signalled with window resize (the hook listens to both).
describe("T34: separator aria-valuemax follows the real reach", () => {
  const geo = { doc: 1265, padL: 112, padR: 288, root: 865, main: 833 };
  let rectDesc: PropertyDescriptor | undefined;
  let rectProto: Record<string, unknown> | undefined;

  beforeEach(() => {
    Object.assign(geo, { doc: 1265, padL: 112, padR: 288, root: 865, main: 833 });
    Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => geo.doc });
    Object.defineProperty(document.body, "clientWidth", { configurable: true, get: () => geo.doc });
    // T35c: the layout follows the media query (innerWidth); no scrollbar in this model.
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => geo.doc });
    document.body.style.paddingLeft = `${geo.padL}px`;
    document.body.style.paddingRight = `${geo.padR}px`;
    rectProto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
    rectDesc = Object.getOwnPropertyDescriptor(rectProto, "getBoundingClientRect");
    const original = rectDesc?.value as ((this: Element) => DOMRect) | undefined;
    Object.defineProperty(rectProto, "getBoundingClientRect", {
      configurable: true,
      writable: true,
      value(this: HTMLElement) {
        const width = this.matches("[data-column=main]") ? geo.main : this.id === "root" ? geo.root : null;
        if (width === null) return original ? original.call(this) : ({ width: 0 } as DOMRect);
        return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
      },
    });
  });

  afterEach(() => {
    delete (document.body as unknown as Record<string, unknown>).clientWidth;
    document.body.style.removeProperty("padding-left");
    document.body.style.removeProperty("padding-right");
    if (rectProto) {
      if (rectDesc) Object.defineProperty(rectProto, "getBoundingClientRect", rectDesc);
      else delete rectProto.getBoundingClientRect;
    }
    const toggle = document.getElementById("sidebar-toggle");
    toggle?.remove();
  });

  const mountInRoot = () => render(<div id="root" style={{ paddingLeft: 16, paddingRight: 16 }}><AddonRoute /></div>).container as HTMLElement;
  const max = (el: HTMLElement, rail: "nav" | "aside") => el.querySelector(handleSelector(rail))!.getAttribute("aria-valuemax");
  /** Set the stubbed geometry (body's padding included), e.g. before mounting. */
  const setGeo = (next: Partial<typeof geo>) => {
    Object.assign(geo, next);
    document.body.style.paddingLeft = `${geo.padL}px`;
    document.body.style.paddingRight = `${geo.padR}px`;
  };
  /** Apply the stubbed geometry and tell the hooks the layout changed. */
  const relayout = (next: Partial<typeof geo>) => {
    setGeo(next);
    fireEvent(window, new window.Event("resize"));
  };

  it("T34: at 1280 the aside's aria-valuemax is where main reaches its minimum (801), not the document width", () => {
    const el = mountInRoot();
    // 288 + (833 - 320) + 0 free margin = 801: what WANDA saw the drag stop at.
    expect(max(el, "aside")).toBe("801");
    const divider = el.querySelector(handleSelector("aside"))!;
    expect(Number(divider.getAttribute("aria-valuemax"))).toBeGreaterThanOrEqual(Number(divider.getAttribute("aria-valuemin")));
    expect(Number(divider.getAttribute("aria-valuemax"))).toBeGreaterThanOrEqual(Number(divider.getAttribute("aria-valuenow")));
  });

  it("T34: on a wide window the free margin beside the 60rem column counts (main is not narrowed first)", () => {
    setGeo({ doc: 1905, root: 960, main: 928 });
    const el = mountInRoot();
    // body content 1905 - 112 - 288 = 1505; #root 960 leaves 545 of margin.
    // 288 + (928 - 320) + 545 = 1441 = 1905 - 112 - 32 - 320.
    expect(max(el, "aside")).toBe("1441");
  });

  it("T34: follows window resizes and the left column's width or collapse", () => {
    const el = mountInRoot();
    expect(max(el, "aside")).toBe("801");
    // The window narrows to 1100: body content 700, all of it #root, main 668.
    relayout({ doc: 1100, root: 700, main: 668 });
    expect(max(el, "aside")).toBe(String(288 + 668 - 320));
    // The left column collapses to its 44px rail: 68px more for #root and main.
    relayout({ padL: 44, root: 768, main: 736 });
    expect(max(el, "aside")).toBe(String(288 + 736 - 320));
  });

  it("T34: restoring from maximized re-syncs it; while maximized it keeps the last real value (main is hidden)", () => {
    const el = mountInRoot();
    expect(max(el, "aside")).toBe("801");
    fireEvent.click(el.querySelector("[data-expand-aside]")!);
    expect((el.querySelector("[data-column=main]") as HTMLElement).hidden).toBe(true);
    // Maximized: main is hidden, so nothing is measured from it.
    relayout({ doc: 1500, root: 960, main: 928 });
    expect(max(el, "aside")).toBe("801");
    fireEvent.click(el.querySelector("[data-expand-aside]")!);
    expect((el.querySelector("[data-column=main]") as HTMLElement).hidden).toBe(false);
    // body content 1500 - 112 - 288 = 1100, #root 960: 140 of margin.
    expect(max(el, "aside")).toBe(String(288 + 928 - 320 + 140));
  });

  it("T34: below lg and while collapsed it keeps the last real value (never negative or NaN)", () => {
    const el = mountInRoot();
    expect(max(el, "aside")).toBe("801");
    relayout({ doc: 900, root: 400, main: 0 });
    expect(max(el, "aside")).toBe("801");
    relayout({ doc: 1265, root: 865, main: 833 });
    expect(max(el, "aside")).toBe("801");
    // Collapsed to the rail: body reserves 44px, not the aside's width.
    const toggle = document.getElementById("addon-aside-toggle") as HTMLInputElement;
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    relayout({ padR: 44, root: 960, main: 928 });
    expect(max(el, "aside")).toBe("801");
    fireEvent.click(toggle);
    relayout({ padR: 288, root: 865, main: 833 });
    expect(max(el, "aside")).toBe("801");
  });

  it("T34: separatorMax never goes below aria-valuemin or aria-valuenow, and never NaN", async () => {
    const { separatorMax } = await import("../../../../lib/web/sidebar-resize");
    const range = { min: 200, max: 4096 };
    expect(separatorMax(range, 288, 801.4)).toBe(801);
    expect(separatorMax(range, 700, 500)).toBe(700); // the window shrank under a wide aside
    expect(separatorMax(range, 200, -50)).toBe(200);
    expect(separatorMax(range, 288, 9999)).toBe(4096);
    expect(separatorMax(range, 288, Number.NaN)).toBe(4096);
    expect(separatorMax({ min: 80, max: 360 }, 112, 192)).toBe(192);
  });

  it("T34 (left column): its aria-valuemax drops below the static 360 when main's minimum stops it first", () => {
    // A wide aside on a 1280 window: main 400, no margin left.
    setGeo({ padR: 700, root: 453, main: 421 });
    // T35d: the right column gives way first, down to its 200 minimum; at that
    // minimum it has nothing left to yield, so main's minimum is the limit.
    window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 200 }));
    const el = mountInRoot();
    // 112 + (421 - 320) = 213, not 360.
    expect(max(el, "nav")).toBe("213");
    // With room to spare it is the column's own 360.
    relayout({ padR: 288, doc: 1905, root: 960, main: 928 });
    expect(max(el, "nav")).toBe("360");
  });

  it("T34 (left column): collapsed to its rail, it keeps the last real value", () => {
    setGeo({ padR: 700, root: 453, main: 421 });
    window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 200 })); // T35d: no yield left
    const el = mountInRoot();
    expect(max(el, "nav")).toBe("213");
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.id = "sidebar-toggle";
    toggle.checked = true;
    document.body.appendChild(toggle);
    relayout({ padL: 44, root: 521, main: 489 });
    expect(max(el, "nav")).toBe("213");
  });
});

// ---- T35: a rail too wide for the space is re-fitted, the choice is kept ----
// A small layout model drives every measurement from the APPLIED widths (the
// :root variables), so a fit really changes what is measured next:
//   body content = viewport - left rail - right rail (44px when collapsed)
//   #root        = min(60rem, body content), padding 2 x 16px (its free margin goes first)
//   shell        = #root - its 2 x 16px padding; its own padding = extra (to force a squeeze)
//   main         = max(320, shell)            (min-width: it overflows)
describe("T35: rails re-fit to the space there is; the chosen width is kept", () => {
  /** doc = clientWidth (no scrollbar); the media query sees doc + scrollbar (innerWidth). */
  const model = { doc: 1905, extra: 0, scrollbar: 0 };
  const restore: Array<() => void> = [];
  const stubOn = (obj: object, key: string, desc: PropertyDescriptor) => {
    const prev = Object.getOwnPropertyDescriptor(obj, key);
    Object.defineProperty(obj, key, { configurable: true, ...desc });
    restore.push(() => (prev ? Object.defineProperty(obj, key, prev) : delete (obj as Record<string, unknown>)[key]));
  };
  const cssPx = (name: string, def: number) => Number.parseFloat(document.documentElement.style.getPropertyValue(name)) || def;
  const checked = (id: string) => !!(document.getElementById(id) as HTMLInputElement | null)?.checked;
  const left = () => (checked("sidebar-toggle") ? 44 : cssPx("--sidebar-w", 112));
  const right = () => (checked("addon-aside-toggle") ? 44 : cssPx("--addon-aside-w", 288));
  const bodyContent = () => model.doc - left() - right();
  /** #root's border box: never below its own 2 x 16px padding, like a browser's. */
  const rootW = () => Math.max(32, Math.min(960, bodyContent()));
  /** Unclamped on purpose: the real shell stops at 0, which the hooks must not rely on. */
  const shellW = () => Math.min(960, bodyContent()) - 32;
  /** What main would get without its min-width: >= 320 means nothing overlaps and nothing scrolls sideways. */
  const mainUnclamped = () => shellW() - model.extra;

  beforeEach(() => {
    Object.assign(model, { doc: 1905, extra: 0, scrollbar: 0 });
    stubOn(document.documentElement, "clientWidth", { get: () => model.doc });
    stubOn(window, "innerWidth", { get: () => model.doc + model.scrollbar });
    stubOn(document.body, "clientWidth", { get: () => model.doc });
    const realStyle = window.getComputedStyle.bind(window);
    stubOn(window, "getComputedStyle", {
      writable: true,
      value: (el: Element) => {
        const style = realStyle(el);
        const pad =
          el === document.body ? { l: left(), r: right() } : el.matches("[data-addon-shell]") ? { l: model.extra, r: 0 } : null;
        if (!pad) return style;
        return new Proxy(style, {
          get: (target, key) =>
            key === "paddingLeft" ? `${pad.l}px` : key === "paddingRight" ? `${pad.r}px` : Reflect.get(target, key),
        });
      },
    });
    const proto = window.HTMLElement.prototype;
    const realRect = proto.getBoundingClientRect;
    stubOn(proto, "getBoundingClientRect", {
      writable: true,
      value(this: HTMLElement) {
        const width = this.matches("[data-column=main]")
          ? Math.max(320, mainUnclamped())
          : this.matches("[data-addon-shell]")
            ? shellW()
            : this.id === "root"
              ? rootW()
              : null;
        if (width === null) return realRect.call(this);
        return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
      },
    });
  });

  afterEach(() => {
    for (const undo of restore.splice(0).reverse()) undo();
    document.getElementById("sidebar-toggle")?.remove();
  });

  const mountInRoot = () => render(<div id="root" style={{ paddingLeft: 16, paddingRight: 16 }}><AddonRoute /></div>).container as HTMLElement;
  const resize = (doc: number) => {
    model.doc = doc;
    fireEvent(window, new window.Event("resize"));
  };
  const asideApplied = () => cssPx("--addon-aside-w", 288);
  const sideApplied = () => cssPx("--sidebar-w", 112);
  const savedAside = () => JSON.parse(window.localStorage.getItem("addon-column-widths") ?? "{}").aside;
  const divider = (el: HTMLElement, rail: "nav" | "aside") => el.querySelector(handleSelector(rail))!;
  const aria = (el: HTMLElement, rail: "nav" | "aside") => ({
    now: Number(divider(el, rail).getAttribute("aria-valuenow")),
    max: Number(divider(el, rail).getAttribute("aria-valuemax")),
  });
  /** In steps, like a real pointer (the drag's clamp re-measures on every move). */
  const dragSteps = (el: HTMLElement, rail: "nav" | "aside", from: number, to: number) => {
    const handle = divider(el, rail);
    fireEvent.pointerDown(handle, { clientX: from, pointerId: 1 });
    const step = from < to ? 40 : -40;
    for (let x = from + step; step > 0 ? x < to : x > to; x += step) fireEvent.pointerMove(window, { clientX: x });
    fireEvent.pointerMove(window, { clientX: to });
    fireEvent.pointerUp(window, { clientX: to });
  };
  /** WANDA's case: at 1920 the right column dragged to 1000. */
  const wideAside = () => {
    const el = mountInRoot();
    dragSteps(el, "aside", 1000, 288);
    expect(asideApplied()).toBe(1000);
    expect(savedAside()).toBe(1000);
    return el;
  };

  it("T35: shrinking the window narrows the applied right width to the reach: main keeps 320, nothing overlaps, no sideways scroll", () => {
    const el = wideAside();
    resize(1100);
    // 1100 - 112 - 32 - 320 = 636.
    expect(asideApplied()).toBe(636);
    expect(mainUnclamped()).toBe(320);
    expect(aria(el, "aside")).toEqual({ now: 636, max: 636 });
  });

  it("T35: the chosen width is kept: not saved by the fit, and growing the window brings it back (up to the reach)", () => {
    const el = wideAside();
    resize(1100);
    expect(savedAside()).toBe(1000);
    // Part way: the reach (1500 - 112 - 32 - 320 = 1036) is past the choice, so the choice is back.
    resize(1300);
    expect(asideApplied()).toBe(1300 - 112 - 32 - 320);
    resize(1500);
    expect(asideApplied()).toBe(1000);
    expect(savedAside()).toBe(1000);
    expect(aria(el, "aside").now).toBe(1000);
    expect(aria(el, "aside").max).toBe(1500 - 112 - 32 - 320);
  });

  it("T35: only a drag, an arrow key or Home changes the saved width", () => {
    const el = wideAside();
    resize(1100);
    fireEvent.keyDown(divider(el, "aside"), { key: "ArrowRight" }); // narrows by 8 from the APPLIED width
    expect(asideApplied()).toBe(628);
    expect(savedAside()).toBe(628);
    resize(1905);
    expect(asideApplied()).toBe(628); // the new choice, not the old 1000
    fireEvent.keyDown(divider(el, "aside"), { key: "Home" });
    expect(savedAside()).toBe(288);
  });

  it("T35: the left column expanding from its rail narrows the right column, not itself", () => {
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.id = "sidebar-toggle";
    toggle.checked = true;
    document.body.appendChild(toggle);
    model.doc = 1100;
    window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 700 }));
    const el = mountInRoot();
    // Left collapsed (44): 1100 - 44 - 32 - 320 = 704 >= 700, so the choice fits.
    expect(asideApplied()).toBe(700);
    toggle.checked = false;
    fireEvent(toggle, new window.Event("change", { bubbles: true }));
    expect(sideApplied()).toBe(112);
    expect(asideApplied()).toBe(636);
    expect(mainUnclamped()).toBe(320);
    expect(aria(el, "aside")).toEqual({ now: 636, max: 636 });
  });

  it("T35: both too wide: the right column gives way first, down to its minimum; only then the left one", () => {
    // Today's minimums never squeeze the left column at lg (1009 - 352 = 657 >= 360 + 200),
    // so the model adds spacing to force it.
    window.localStorage.setItem("ucc:sidebar-w:v1", "360");
    window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 1000 }));
    model.doc = 1300;
    const el = mountInRoot();
    // Room for both rails: 1300 - 32 - 320 = 948; the left keeps its 360, the right takes 588.
    expect(sideApplied()).toBe(360);
    expect(asideApplied()).toBe(588);
    // Squeezed by 400 more: the right goes to its 200 minimum first, the left takes the rest.
    model.extra = 400;
    resize(1300);
    expect(asideApplied()).toBe(200);
    expect(sideApplied()).toBe(1300 - 32 - 400 - 320 - 200);
    expect(mainUnclamped()).toBe(320);
    expect(aria(el, "nav").now).toBe(sideApplied());
    expect(aria(el, "nav").max).toBeGreaterThanOrEqual(aria(el, "nav").now);
    // Space back: both return to their choices.
    model.extra = 0;
    resize(1905);
    expect(sideApplied()).toBe(360);
    expect(asideApplied()).toBe(1000);
  });

  it("T35: below lg, collapsed or maximized nothing is applied; leaving each state fits", () => {
    const el = wideAside();
    resize(900);
    expect(asideApplied()).toBe(1000);
    resize(1100);
    expect(asideApplied()).toBe(636);
    resize(1905);
    expect(asideApplied()).toBe(1000);
    // Collapsed: the body reserves 44px, the width waits.
    const toggle = document.getElementById("addon-aside-toggle") as HTMLInputElement;
    fireEvent.click(toggle);
    resize(1100);
    expect(asideApplied()).toBe(1000);
    fireEvent.click(toggle);
    expect(asideApplied()).toBe(636);
    // Maximized: main is hidden, nothing is measured or applied.
    resize(1905);
    expect(asideApplied()).toBe(1000);
    fireEvent.click(el.querySelector("[data-expand-aside]")!);
    resize(1100);
    expect(asideApplied()).toBe(1000);
    fireEvent.click(el.querySelector("[data-expand-aside]")!);
    expect(asideApplied()).toBe(636);
    expect(aria(el, "aside")).toEqual({ now: 636, max: 636 });
  });

  it("T35: loading with a saved width too wide for the window applies it clamped and keeps the saved value", () => {
    window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 1500 }));
    model.doc = 1100;
    const el = mountInRoot();
    expect(asideApplied()).toBe(636);
    expect(savedAside()).toBe(1500);
    expect(aria(el, "aside")).toEqual({ now: 636, max: 636 });
    resize(1905);
    expect(asideApplied()).toBe(1905 - 112 - 32 - 320);
  });

  it("T35: no feedback loop: one resize writes the width once, a repeat writes nothing", () => {
    wideAside();
    const style = document.documentElement.style;
    const realSet = style.setProperty.bind(style);
    let writes = 0;
    stubOn(style, "setProperty", {
      writable: true,
      value: (name: string, value: string) => {
        if (name === "--addon-aside-w") writes++;
        return realSet(name, value);
      },
    });
    resize(1100);
    expect(writes).toBe(1);
    resize(1100);
    expect(writes).toBe(1);
  });

  // ---- T35b: a drag only saves what it changed, and always ends ----
  const savedSide = () => Number(window.localStorage.getItem("ucc:sidebar-w:v1"));
  /** Both rails squeezed (as in the right-first test): the left shows less than its chosen 360. */
  const squeezedBoth = () => {
    window.localStorage.setItem("ucc:sidebar-w:v1", "360");
    window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 1000 }));
    model.doc = 1300;
    model.extra = 400;
    const el = mountInRoot();
    expect(asideApplied()).toBe(200);
    expect(sideApplied()).toBe(348);
    return el;
  };

  it("T35b: a press on the right divider that never moves saves nothing and keeps the chosen width", () => {
    const el = wideAside();
    resize(1100);
    expect(asideApplied()).toBe(636);
    fireEvent.pointerDown(divider(el, "aside"), { clientX: 500, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 500 });
    expect(savedAside()).toBe(1000);
    resize(1905);
    expect(asideApplied()).toBe(1000);
  });

  it("T35b: a press on the left handle that never moves saves nothing and keeps the chosen width", () => {
    const el = squeezedBoth();
    fireEvent.pointerDown(divider(el, "nav"), { clientX: 348, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 348 });
    expect(savedSide()).toBe(360);
    model.extra = 0;
    resize(1905);
    expect(sideApplied()).toBe(360);
  });

  for (const rail of ["aside", "nav"] as const) {
    const applied = rail === "aside" ? asideApplied : sideApplied;
    const saved = rail === "aside" ? savedAside : savedSide;
    it(`T35b: pointercancel ends a ${rail} drag: listeners detached, the shown width saved, fits run again`, () => {
      const el = mountInRoot();
      const start = applied();
      // Widen by 40 either way (the aside's handle is its left edge).
      fireEvent.pointerDown(divider(el, rail), { clientX: 600, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: rail === "aside" ? 560 : 640 });
      expect(applied()).toBe(start + 40);
      fireEvent.pointerCancel(window, { pointerId: 1 });
      expect(saved()).toBe(start + 40);
      // Detached: later moves do nothing.
      fireEvent.pointerMove(window, { clientX: rail === "aside" ? 200 : 1000 });
      expect(applied()).toBe(start + 40);
      // No longer dragging: a squeeze fits again (the right column gives way first).
      model.extra = 2000;
      resize(1300);
      expect(asideApplied()).toBe(200);
      expect(sideApplied()).toBeLessThan(rail === "nav" ? start + 40 : start + 1);
    });

    it(`T35b: unmounting mid-${rail}-drag leaves no window listeners behind`, () => {
      const { container, unmount } = render(
        <div id="root" style={{ paddingLeft: 16, paddingRight: 16 }}><AddonRoute /></div>,
      );
      fireEvent.pointerDown(divider(container as HTMLElement, rail), { clientX: 600, pointerId: 1 });
      const name = rail === "aside" ? "--addon-aside-w" : "--sidebar-w";
      const before = document.documentElement.style.getPropertyValue(name);
      const removed: string[] = [];
      const realRemove = window.removeEventListener.bind(window);
      stubOn(window, "removeEventListener", {
        writable: true,
        value: (type: string, ...rest: [EventListenerOrEventListenerObject, (boolean | EventListenerOptions)?]) => {
          removed.push(type);
          return realRemove(type, ...rest);
        },
      });
      unmount();
      fireEvent.pointerMove(window, { clientX: 100 });
      fireEvent.pointerUp(window, { clientX: 100 });
      expect(document.documentElement.style.getPropertyValue(name)).toBe(before);
      expect(removed).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel"]));
    });
  }

  // ---- T35d: the right column gives way first, also when the USER widens the left ----
  describe("T35d: a left drag or arrow key may take what the right column can yield", () => {
    /** WANDA's case: clientWidth 1265, left 360, right chosen 1000 → shown 553, main 320. */
    const wanda = () => {
      window.localStorage.setItem("ucc:sidebar-w:v1", "360");
      window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 1000 }));
      model.doc = 1265;
      const el = mountInRoot();
      expect([sideApplied(), asideApplied(), mainUnclamped()]).toEqual([360, 553, 320]);
      return el;
    };
    const savedSide = () => Number(window.localStorage.getItem("ucc:sidebar-w:v1"));
    /** A stepped drag that checks every step: main >= 320 (no overlap, no sideways scroll). */
    const dragChecked = (el: HTMLElement, rail: "nav" | "aside", from: number, to: number, step = 20) => {
      fireEvent.pointerDown(divider(el, rail), { clientX: from, pointerId: 1 });
      const dir = from < to ? step : -step;
      for (let x = from + dir; dir > 0 ? x < to : x > to; x += dir) {
        fireEvent.pointerMove(window, { clientX: x });
        expect(mainUnclamped()).toBeGreaterThanOrEqual(320);
      }
      fireEvent.pointerMove(window, { clientX: to });
      expect(mainUnclamped()).toBeGreaterThanOrEqual(320);
      fireEvent.pointerUp(window, { clientX: to });
    };

    it("T35d: -120 then +120 in separate left drags both work; the right shrinks live at every step", () => {
      const el = wanda();
      dragChecked(el, "nav", 360, 240);
      expect([sideApplied(), asideApplied()]).toEqual([240, 673]);
      dragChecked(el, "nav", 240, 360);
      expect([sideApplied(), asideApplied(), mainUnclamped()]).toEqual([360, 553, 320]);
      expect(savedSide()).toBe(360);
    });

    it("T35d: Home then ArrowRight widens the left; the right gives way", () => {
      const el = wanda();
      fireEvent.keyDown(divider(el, "nav"), { key: "Home" });
      expect([sideApplied(), asideApplied()]).toEqual([112, 801]);
      for (let i = 0; i < 3; i++) fireEvent.keyDown(divider(el, "nav"), { key: "ArrowRight" });
      expect([sideApplied(), asideApplied(), mainUnclamped()]).toEqual([136, 777, 320]);
      expect(savedSide()).toBe(136);
    });

    it("T35d: within one drag, out and back ends at the start widths", () => {
      const el = wanda();
      fireEvent.pointerDown(divider(el, "nav"), { clientX: 360, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 240 });
      expect(asideApplied()).toBe(673);
      fireEvent.pointerMove(window, { clientX: 360 });
      fireEvent.pointerUp(window, { clientX: 360 });
      expect([sideApplied(), asideApplied()]).toEqual([360, 553]);
    });

    it("T35d: the left's aria-valuemax is what one big pointer jump really reaches, the right's yield included", () => {
      // Squeezed (shell padding 300) so the yield, not 360, is the limit.
      window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 400 }));
      model.extra = 300;
      model.doc = 1265;
      const el = mountInRoot();
      // Rails share 1265 - 32 - 300 - 320 = 613: the right's choice of 400 fits.
      expect([sideApplied(), asideApplied()]).toEqual([112, 400]);
      // Main's slack (613 - 112 - 400 = 101) plus the right's yield (400 - 200 = 200): 413 > 360.
      expect(aria(el, "nav").max).toBe(360);
      model.extra = 500; // rails share 413: the right fits to 301; the left's limit is 112 + 0 + 101 = 213.
      resize(1265);
      expect(asideApplied()).toBe(301);
      const max = aria(el, "nav").max;
      expect(max).toBe(213);
      fireEvent.pointerDown(divider(el, "nav"), { clientX: 112, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 3000 });
      expect(mainUnclamped()).toBeGreaterThanOrEqual(320);
      fireEvent.pointerUp(window, { clientX: 3000 });
      expect(sideApplied()).toBe(max);
      expect(asideApplied()).toBe(200);
      expect(mainUnclamped()).toBe(320);
    });

    it("T35d: the right's chosen and saved width never changes because of a left change; it comes back when space returns", () => {
      const el = wanda();
      dragChecked(el, "nav", 360, 240);
      fireEvent.keyDown(divider(el, "nav"), { key: "Home" });
      for (let i = 0; i < 5; i++) fireEvent.keyDown(divider(el, "nav"), { key: "ArrowRight" });
      expect(savedAside()).toBe(1000);
      resize(1905);
      expect(asideApplied()).toBe(1000);
    });

    it("T35d: right collapsed: no yield, the left's limit is its own reach", () => {
      window.localStorage.setItem("ucc:sidebar-w:v1", "112");
      window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 400 }));
      // Rails share 1265 - 32 - 563 - 320 = 350: the right shows 350 - 112 = 238.
      model.extra = 563;
      model.doc = 1265;
      const el = mountInRoot();
      expect(asideApplied()).toBe(238);
      fireEvent.click(document.getElementById("addon-aside-toggle")!);
      // Collapsed right = 44: the left reaches 350 - 44 = 306; its 238 - 200 = 38 is NOT counted.
      expect(aria(el, "nav").max).toBe(306);
      dragChecked(el, "nav", 112, 3000, 400);
      expect(sideApplied()).toBe(306);
      expect(asideApplied()).toBe(238); // its width waits, untouched
    });

    it("T35d: right maximized: no yield, and the right's width is not touched by a left drag", () => {
      const el = wanda();
      fireEvent.click(el.querySelector("[data-expand-aside]")!);
      fireEvent.pointerDown(divider(el, "nav"), { clientX: 360, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 100 });
      fireEvent.pointerUp(window, { clientX: 100 });
      expect(asideApplied()).toBe(553);
      fireEvent.click(el.querySelector("[data-expand-aside]")!);
      expect(asideApplied()).toBe(Math.min(1000, 1265 - sideApplied() - 32 - 320));
    });

    it("T35d: no announce loop: one left move settles in two rail-change events, and the fit never moves the dragged left", () => {
      const el = wanda();
      let events = 0;
      const count = () => void (events += 1);
      window.addEventListener("ucc:rail-change", count);
      try {
        fireEvent.pointerDown(divider(el, "nav"), { clientX: 360, pointerId: 1 });
        fireEvent.pointerMove(window, { clientX: 300 });
        // The left's own (1), then the right's re-fit (2); the left's fit then changes nothing.
        expect(events).toBe(2);
        expect([sideApplied(), asideApplied()]).toEqual([300, 613]);
        events = 0;
        fireEvent.pointerMove(window, { clientX: 300 }); // no change, no event
        expect(events).toBe(0);
        fireEvent.pointerUp(window, { clientX: 300 });
        expect(sideApplied()).toBe(300);
      } finally {
        window.removeEventListener("ucc:rail-change", count);
      }
    });

    it("T35d: the right's own drag does not push the left", () => {
      const el = wanda();
      dragChecked(el, "aside", 900, 0, 100);
      expect(sideApplied()).toBe(360);
      expect(asideApplied()).toBe(553);
    });
  });

  // ---- T35c: "desktop" is the CSS breakpoint (scrollbar included), not clientWidth ----
  describe("T35c: the desktop guard agrees with the lg media query (15px scrollbar)", () => {
    /**
     * The media query, stubbed on its own. As in a browser, `matches` is
     * evaluated when read (against innerWidth: the scrollbar included); only
     * WHEN its change event is delivered varies, before or after the size events.
     */
    const media = {
      get on() {
        return window.innerWidth >= 1024;
      },
      listeners: new Set<() => void>(),
    };
    beforeEach(() => {
      model.scrollbar = 15;
      media.listeners.clear();
      const mql = {
        media: "(min-width: 64rem)",
        get matches() {
          return media.on;
        },
        addEventListener: (_: string, fn: () => void) => media.listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => media.listeners.delete(fn),
      };
      stubOn(window, "matchMedia", { writable: true, value: () => mql });
    });
    const fireMediaChange = () => {
      for (const fn of [...media.listeners]) fn();
    };
    /**
     * The window becomes `inner` wide (clientWidth inner - 15). When that
     * crosses the breakpoint, the media query's change event is delivered
     * before or after the size event.
     */
    const sizeTo = (inner: number, mediaFirst = false) => {
      const was = media.on;
      model.doc = inner - model.scrollbar;
      const crossed = media.on !== was;
      if (mediaFirst && crossed) fireMediaChange();
      resize(model.doc);
      if (!mediaFirst && crossed) fireMediaChange();
    };
    const bothWide = () => {
      window.localStorage.setItem("ucc:sidebar-w:v1", "360");
      window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 1000 }));
      model.doc = 1920 - 15;
      const el = mountInRoot();
      expect(sideApplied()).toBe(360);
      expect(asideApplied()).toBe(1000);
      return el;
    };
    /** The right reach with the left at 360: clientWidth - 360 - 32 - 320. */
    const reachAt = (inner: number) => inner - 15 - 360 - 32 - 320;

    it("T35c: a direct jump from 1920 to 1024 fits: no overlap, no sideways scroll, aria-valuemax = reach", () => {
      const el = bothWide();
      sizeTo(1024);
      expect(asideApplied()).toBe(reachAt(1024));
      expect(sideApplied()).toBe(360);
      expect(mainUnclamped()).toBe(320);
      expect(aria(el, "aside")).toEqual({ now: reachAt(1024), max: reachAt(1024) });
    });

    for (const inner of [1024, 1030, 1038]) {
      it(`T35c: at ${inner} (clientWidth ${inner - 15}) fits run and aria-valuemax equals the reach`, () => {
        window.localStorage.setItem("ucc:sidebar-w:v1", "360");
        window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 273 }));
        model.doc = 1920 - 15;
        const el = mountInRoot();
        sizeTo(inner);
        const reach = reachAt(inner);
        expect(asideApplied()).toBe(Math.min(273, reach));
        expect(mainUnclamped()).toBeGreaterThanOrEqual(320);
        expect(aria(el, "aside").max).toBe(reach);
        expect(aria(el, "nav").now).toBe(360);
      });
    }

    for (const mediaFirst of [false, true]) {
      const order = mediaFirst ? "the media query flips first" : "the size event comes first";
      it(`T35c: at 1023 and below nothing is applied; crossing back re-fits (${order})`, () => {
        const el = bothWide();
        sizeTo(1023, mediaFirst);
        expect(media.on).toBe(false);
        expect(asideApplied()).toBe(1000);
        expect(sideApplied()).toBe(360);
        sizeTo(900, mediaFirst);
        expect(asideApplied()).toBe(1000);
        sizeTo(1024, mediaFirst);
        expect(asideApplied()).toBe(reachAt(1024));
        expect(aria(el, "aside")).toEqual({ now: reachAt(1024), max: reachAt(1024) });
        sizeTo(1023, mediaFirst);
        expect(asideApplied()).toBe(reachAt(1024));
        sizeTo(1920, mediaFirst);
        expect(asideApplied()).toBe(1000);
      });
    }

    it("T35c: the media change alone re-fits (no size event after it)", () => {
      bothWide();
      sizeTo(1000);
      // The new size with no size event (it was delivered while still below lg).
      model.doc = 1024 - 15;
      fireMediaChange();
      expect(asideApplied()).toBe(reachAt(1024));
    });

    it("T35c: a press on the handle at 1024 starts a drag (the pointer guard uses the media query too)", () => {
      const el = bothWide();
      sizeTo(1024);
      const before = asideApplied();
      fireEvent.pointerDown(divider(el, "aside"), { clientX: 600, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 640 });
      fireEvent.pointerUp(window, { clientX: 640 });
      expect(asideApplied()).toBe(before - 40);
      expect(savedAside()).toBe(before - 40);
    });
  });
});
