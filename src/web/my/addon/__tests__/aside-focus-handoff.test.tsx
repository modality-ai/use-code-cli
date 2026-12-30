import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import AddonRoute from "./addon-route";

/**
 * T17: the right column's toggles hand focus to their counterpart like the
 * left column's (ColumnToggle focusNext): collapse -> expand, expand ->
 * collapse, focus({ preventScroll: true }). Before, focus fell to <body> and
 * keyboard users lost their place. The real /my/addon route, in StrictMode.
 */

afterEach(() => cleanIt({ withoutJsdom: true }));

const labels = (el: HTMLElement) => [...el.querySelectorAll<HTMLLabelElement>('label[for="addon-aside-toggle"]')];
const collapseOf = (el: HTMLElement) => labels(el).find((l) => l.getAttribute("aria-label") === "Collapse right panel")!;
const reopenOf = (el: HTMLElement) => labels(el).find((l) => l.getAttribute("aria-label") === "Expand right panel")!;

describe("T17: the right column toggle keeps keyboard focus", () => {
  it("click and keyboard: collapse -> focus on Expand, expand -> focus on Collapse; no page scroll; StrictMode", async () => {
    render(<div />);
    cleanIt({ withoutJsdom: true });
    const win = (globalThis as any).window;
    const proto = win.HTMLElement.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "focus");
    const focused: Array<{ el: unknown; options: unknown }> = [];
    Object.defineProperty(proto, "focus", {
      configurable: true,
      writable: true,
      value(this: HTMLElement, options?: FocusOptions) {
        focused.push({ el: this, options });
      },
    });
    const pageScrolls: unknown[] = [];
    const scrollTo = win.scrollTo;
    win.scrollTo = (...a: unknown[]) => void pageScrolls.push(a);
    try {
      const el = render(
        <React.StrictMode>
          <AddonRoute />
        </React.StrictMode>,
      ).container as HTMLElement;
      await act();
      const box = el.querySelector<HTMLInputElement>("input#addon-aside-toggle")!;
      focused.length = 0;
      // Click: collapse, then expand.
      await act(() => void collapseOf(el).dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true })), 50);
      expect(box.checked).toBe(true);
      expect(focused).toEqual([{ el: reopenOf(el), options: { preventScroll: true } }]);
      await act(() => void reopenOf(el).dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true })), 50);
      expect(box.checked).toBe(false);
      expect(focused.at(-1)).toEqual({ el: collapseOf(el), options: { preventScroll: true } });
      // Keyboard: Enter on collapse, then Space on expand.
      await act(() => void collapseOf(el).dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true })), 50);
      expect(box.checked).toBe(true);
      expect(focused.at(-1)).toEqual({ el: reopenOf(el), options: { preventScroll: true } });
      await act(() => void reopenOf(el).dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true })), 50);
      expect(box.checked).toBe(false);
      expect(focused.at(-1)).toEqual({ el: collapseOf(el), options: { preventScroll: true } });
      // Exactly one handoff per toggle, never the checkbox, never the page.
      expect(focused).toHaveLength(4);
      expect(focused.some((f) => f.el === box)).toBe(false);
      expect(pageScrolls).toEqual([]);
    } finally {
      win.scrollTo = scrollTo;
      if (original) Object.defineProperty(proto, "focus", original);
      else delete proto.focus;
    }
  });

  it("its hooks stay apart from the sidebar's: data-aside-toggle, never data-sidebar-toggle", () => {
    const el = render(<AddonRoute />).container as HTMLElement;
    expect(collapseOf(el).getAttribute("data-aside-toggle")).toBe("collapse");
    expect(reopenOf(el).getAttribute("data-aside-toggle")).toBe("reopen");
    for (const l of labels(el)) expect(l.hasAttribute("data-sidebar-toggle")).toBe(false);
  });
});

describe("T18: the collapsed right column adds no height on phones", () => {
  // At 390 the rail stacked like the desktop rail: pt-2 + a 24px divider +
  // gap-2 above the 24px toggle (64px) where the open header row is 24 + mb-2
  // (32px): collapsing made the page 32px TALLER (9143 -> 9175).
  it("below lg the rail is one row (toggle only, no divider, no top padding); lg+ keeps the vertical rail", () => {
    const el = render(<AddonRoute />).container as HTMLElement;
    const rail = el.querySelector("[data-aside-rail]")!;
    const cls = rail.getAttribute("class")!.split(/\s+/);
    for (const c of ["max-lg:flex-row", "max-lg:justify-end", "max-lg:gap-0", "max-lg:pt-0"]) expect(cls).toContain(c);
    // Desktop unchanged: the vertical rail with its divider.
    for (const c of ["hidden", "peer-checked:flex", "flex-col", "items-center", "gap-2", "pt-2"]) expect(cls).toContain(c);
    const divider = rail.querySelector("span[aria-hidden]")!;
    expect(divider.getAttribute("class")).toContain("max-lg:hidden");
    expect(divider.getAttribute("class")).toContain("h-6");
    // What stays in the collapsed phone row: just the 24px toggle, no taller
    // than the open header row's controls (24px, plus that row's mb-2).
    expect([...rail.children].filter((c) => !c.getAttribute("class")?.includes("max-lg:hidden")).map((c) => c.getAttribute("aria-label"))).toEqual([
      "Expand right panel",
    ]);
    expect(el.querySelector('[data-aside-header] > div')!.getAttribute("class")).toContain("mb-2");
  });
});
