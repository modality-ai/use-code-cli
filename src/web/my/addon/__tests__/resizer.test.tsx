import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup, fireEvent } from "@testing-library/react";
import { render } from "reshow-unit";
import React from "react";
import AddonPage from "../page";
import { isolateDom } from "../../../../lib/testing/isolate-dom";

/**
 * Resizing the addon rails. The resizer is the route's client root: it renders
 * the shell and both dividers, writes --addon-nav-w (on :root) /
 * --addon-aside-w (on the shell), clamps each rail, and remembers the widths
 * in localStorage.
 *
 * The test DOM has no layout: window.innerWidth defaults to 0, and the
 * dividers only act from lg (1024px) up, so each case sets a desktop viewport.
 * localStorage is only exposed on window there (not as a global) - in a
 * browser they are the same object.
 */
isolateDom({ url: "http://localhost/my/addon" });

/**
 * The shell's width in the measured browser at 1280 (the 60rem column): the
 * resize budget is the shell's width minus main's minimum and the gap, so
 * 1006 gives the aside a 670px maximum. jsdom has no layout - clientWidth is
 * 0 - so the shell is stubbed for every case. It is done on the prototype
 * because the mount effect applies saved widths before a test could stub the
 * element it renders.
 */
const SHELL_W = 1006;
let proto: Record<string, unknown> | undefined;
let clientWidthDesc: PropertyDescriptor | undefined;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 1400, configurable: true, writable: true });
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
  if (!proto) return;
  if (clientWidthDesc) Object.defineProperty(proto, "clientWidth", clientWidthDesc);
  else delete proto.clientWidth;
  proto = undefined;
});

const mount = () => render(<AddonPage />).container as HTMLElement;

// The nav width lives on :root (the rail is outside the shell), the aside
// width on the shell itself.
const rootOf = () => document.documentElement;
const shellOf = (el: HTMLElement) => el.querySelector<HTMLElement>("[data-addon-shell]")!;
const widthOf = (el: HTMLElement, rail: "nav" | "aside") => {
  const host = rail === "nav" ? rootOf() : shellOf(el);
  return host.style.getPropertyValue(`--addon-${rail}-w`);
};

const drag = (el: HTMLElement, rail: "nav" | "aside", from: number, to: number) => {
  const divider = el.querySelector(`[data-resize="${rail}"]`)!;
  fireEvent.pointerDown(divider, { clientX: from, pointerId: 1 });
  fireEvent.pointerMove(window, { clientX: to });
  fireEvent.pointerUp(window, { clientX: to });
};

describe("AddonResizer", () => {
  it("widens the nav rail by dragging its divider", () => {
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
    // A huge drag stops where the shell can no longer reserve room for main:
    // shell 1006 - main 320 - gap 16 = 670.
    drag(el, "aside", 1100, -5000);
    expect(widthOf(el, "aside")).toBe("670px");
  });

  it("keeps main usable when the nav is already wide", () => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1400, configurable: true });
    const el = mount();
    drag(el, "nav", 112, 5000);
    expect(widthOf(el, "nav")).toBe("360px");
    // The aside's budget is the shell's, not the viewport's: the nav does not
    // shrink it (the shell's padding-right is what the aside reserves).
    drag(el, "aside", 1100, -5000);
    expect(widthOf(el, "aside")).toBe("670px");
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
    const divider = el.querySelector('[data-resize="nav"]')!;
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(widthOf(el, "nav")).toBe("120px");
    fireEvent.keyDown(divider, { key: "Home" });
    expect(widthOf(el, "nav")).toBe("112px");
  });

  it("expands the aside to the page with the button, then restores it", () => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1400, configurable: true });
    const el = mount();
    const button = el.querySelector<HTMLButtonElement>("[data-expand-aside]")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    // As wide as the shell can reserve while main keeps its minimum:
    // shell 1006 - 320 - 16 = 670.
    expect(widthOf(el, "aside")).toBe("670px");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(button);
    expect(widthOf(el, "aside")).toBe("288px");
    expect(button.getAttribute("aria-expanded")).toBe("false");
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
