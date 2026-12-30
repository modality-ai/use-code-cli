import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { render, cleanIt, fireEvent } from "reshow-unit";
import React from "react";
import AddonRoute from "./addon-route";
import { isolateDom } from "../../../../lib/testing/isolate-dom";
import { named } from "../../../../lib/__tests__/named-cases";

/**
 * The right panel's RULES, one describe each, so fixing one cannot silently
 * break another. Behaviour details live in resizer.test.tsx; this file only
 * pins the contract:
 *
 * 1. Maximized, there is exactly ONE control: restore.
 * 2. Maximized, the panel covers main.
 * 3. Dragging a divider never takes main below its min width.
 * 4. That minimum counts main's padding, border, margin and every other space
 *    around it - it is main's real box, not an estimate from constants.
 *
 * jsdom has no layout, so a small LAYOUT MODEL stands in for the browser. Body
 * reserves both rails (padding-left: the left column's --sidebar-w, Phase 21;
 * padding-right: aside); the app
 * column is capped and centered in what is left, so a rail first takes the
 * free margin and only then narrows main; the shell's padding and main's
 * margins come off the column. Rules 3 and 4 are asserted against that model,
 * with deliberately non-default spacing so a constant-based clamp would fail
 * them.
 */
isolateDom({ url: "http://localhost/my/addon" });

const MAIN_MIN = 320;

/** The page the model lays out; override per test. */
type Layout = {
  viewport: number;
  /** The app column's max width (the free margin beside it is what a rail takes first). */
  columnMax: number;
  /** The column's and shell's horizontal padding together. */
  shellPadX: number;
  /** main's horizontal margins (left + right). */
  mainMarginX: number;
};
let layout: Layout;

const rootVar = (name: string, def: number) =>
  Number.parseFloat(document.documentElement.style.getPropertyValue(name)) || def;
/** The app column: what body leaves between the two rails, capped. */
function column(): number {
  const free = layout.viewport - rootVar("--sidebar-w", 112) - rootVar("--addon-aside-w", 288);
  return Math.min(free, layout.columnMax);
}
/** What main WOULD get without its min-width - the clamp must keep it >= min. */
function mainUnclamped(): number {
  return column() - layout.shellPadX - layout.mainMarginX;
}
/** main's border box, as the browser would lay it out under the model. */
function mainBorderBox(): number {
  // min-width on main: the browser never shrinks it below, it overflows.
  return Math.max(MAIN_MIN, mainUnclamped());
}

let restore: Array<() => void> = [];
const stub = (obj: object, key: string, desc: PropertyDescriptor) => {
  const prev = Object.getOwnPropertyDescriptor(obj, key);
  Object.defineProperty(obj, key, { configurable: true, ...desc });
  restore.push(() => {
    if (prev) Object.defineProperty(obj, key, prev);
    else delete (obj as Record<string, unknown>)[key];
  });
};

beforeEach(() => {
  layout = { viewport: 1400, columnMax: 100_000, shellPadX: 48, mainMarginX: 40 };
  stub(window, "innerWidth", { get: () => layout.viewport });
  stub(document.documentElement, "clientWidth", { get: () => layout.viewport });
  const proto = window.HTMLElement.prototype;
  const clientWidth = Object.getOwnPropertyDescriptor(window.Element.prototype, "clientWidth")
    ?? Object.getOwnPropertyDescriptor(proto, "clientWidth");
  stub(proto, "clientWidth", {
    get(this: HTMLElement) {
      if (this.matches("[data-addon-shell]")) return column() - layout.shellPadX;
      return (clientWidth?.get as (() => number) | undefined)?.call(this) ?? 0;
    },
  });
  const rect = proto.getBoundingClientRect;
  stub(proto, "getBoundingClientRect", {
    value(this: HTMLElement) {
      if (this.matches("[data-column=main]") && !this.hidden) {
        const width = mainBorderBox();
        return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, width, height: 0, toJSON() {} };
      }
      return rect.call(this);
    },
  });
});

afterEach(() => {
  cleanIt({ withoutJsdom: true });
  window.localStorage?.clear();
  document.documentElement.style.removeProperty("--sidebar-w");
  document.documentElement.style.removeProperty("--addon-aside-w");
  for (const undo of restore.reverse()) undo();
  restore = [];
});

const defaults = (): Layout => ({ viewport: 1400, columnMax: 100_000, shellPadX: 48, mainMarginX: 40 });
/** Between two cases of one test. */
const fresh = () => {
  cleanIt({ withoutJsdom: true });
  window.localStorage?.clear();
  document.documentElement.style.removeProperty("--sidebar-w");
  document.documentElement.style.removeProperty("--addon-aside-w");
  layout = defaults();
};
const mount = () => render(<AddonRoute />).container as HTMLElement;
const maximize = (el: HTMLElement) =>
  fireEvent.click(el.querySelector<HTMLButtonElement>("[data-expand-aside]")!);
const mainOf = (el: HTMLElement) => el.querySelector<HTMLElement>("[data-column=main]")!;
const asideOf = (el: HTMLElement) => el.querySelector<HTMLElement>("[data-column=aside]")!;

/**
 * Every control a user can reach in the aside: clickable or focusable, and not
 * inside something hidden. tabIndex -1 is out of the keyboard's reach.
 */
function reachableControls(root: HTMLElement): HTMLElement[] {
  const candidates = root.querySelectorAll<HTMLElement>(
    'button, input, select, textarea, a[href], label[for], [role="button"], [role="separator"], [tabindex]',
  );
  return [...candidates].filter((node) => {
    if (node.closest("[hidden]")) return false;
    const clickable =
      node.matches('button, a[href], label[for], [role="button"], [role="separator"]');
    return clickable || node.tabIndex >= 0;
  });
}

// "nav" is the left column now: the page's own SideBarColumn and its handle.
const handleSelector = (rail: "nav" | "aside") => (rail === "nav" ? "[data-sidebar-resize]" : '[data-resize="aside"]');
const drag = (el: HTMLElement, rail: "nav" | "aside", from: number, to: number) => {
  const divider = el.querySelector(handleSelector(rail))!;
  fireEvent.pointerDown(divider, { clientX: from, pointerId: 1 });
  // In steps, like a real pointer: the clamp re-measures main on every move.
  const step = from < to ? 40 : -40;
  for (let x = from + step; step > 0 ? x < to : x > to; x += step) {
    fireEvent.pointerMove(window, { pointerId: 1, clientX: x });
  }
  fireEvent.pointerMove(window, { pointerId: 1, clientX: to });
  fireEvent.pointerUp(window, { pointerId: 1, clientX: to });
};

describe("right panel rule 1: maximized, the ONLY control is restore", () => {
  it("leaves exactly one reachable control, and it restores", async () => {
    await named("leaves exactly one reachable control, and it restores", async () => {
      const el = mount();
      expect(reachableControls(asideOf(el)).length).toBeGreaterThan(1);
      maximize(el);
      const controls = reachableControls(asideOf(el));
      expect(controls).toHaveLength(1);
      const [only] = controls;
      expect(only!.getAttribute("aria-label")).toBe("Restore right panel width");
      expect(only!.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(only!);
      expect(el.querySelector("[data-addon-shell]")!.hasAttribute("data-expanded")).toBe(false);
    });
    fresh();
    await named("has no drag handle while maximized", async () => {
      const el = mount();
      maximize(el);
      expect(el.querySelector<HTMLElement>('[data-resize="aside"]')!.closest("[hidden]")).toBeTruthy();
    });
    fresh();
    await named("keeps the hidden state checkbox out of the tab order", async () => {
      const el = mount();
      expect(el.querySelector<HTMLInputElement>("#addon-aside-toggle")!.tabIndex).toBe(-1);
    });
  });
});

describe("right panel rule 2: maximized, the panel covers main", () => {
  it("covers main from the left column's edge, also when that column is resized", async () => {
    await named("anchors the aside from the left column's edge to the viewport's, above main", async () => {
      const el = mount();
      maximize(el);
      expect(el.querySelector("[data-addon-shell]")!.hasAttribute("data-expanded")).toBe(true);
      const cls = asideOf(el).className.split(/\s+/);
      // Fixed to the viewport, full height, on top.
      for (const c of ["lg:fixed", "lg:top-0", "lg:bottom-0", "lg:right-0", "lg:z-10"]) {
        expect(cls).toContain(c);
      }
      // Left edge = the left column's current edge (--sidebar-edge: its width,
      // or the 44px rail when collapsed; a CSS variable, so a drag, a collapse
      // or a window resize keeps it there), width from the two edges - NOT a
      // measured width.
      expect(cls).toContain("lg:group-data-expanded/shell:left-(--sidebar-edge)");
      expect(cls).toContain("lg:group-data-expanded/shell:w-auto");
      // The shell is the group those variants read.
      expect(el.querySelector("[data-addon-shell]")!.className.split(/\s+/)).toContain("group/shell");
    });
    fresh();
    await named("takes main out of view, and brings it back on restore", async () => {
      const el = mount();
      maximize(el);
      expect(mainOf(el).hidden).toBe(true);
      maximize(el);
      expect(mainOf(el).hidden).toBe(false);
    });
    fresh();
    await named("stays covering when the left column is resized while maximized", async () => {
      const el = mount();
      maximize(el);
      fireEvent.keyDown(el.querySelector(handleSelector("nav"))!, { key: "ArrowRight" });
      expect(mainOf(el).hidden).toBe(true);
      expect(el.querySelector("[data-addon-shell]")!.hasAttribute("data-expanded")).toBe(true);
    });
  });
});

describe("right panel rule 3: dragging keeps main's min width", () => {
  it("neither rail, by drag, key or saved width, takes main below its minimum", async () => {
    await named("stops the aside where main reaches its minimum", async () => {
      const el = mount();
      drag(el, "aside", 1100, -3000);
      expect(mainUnclamped()).toBeGreaterThanOrEqual(MAIN_MIN);
      // ...and it gets there: the limit is main's minimum, not something earlier.
      expect(mainUnclamped()).toBeLessThan(MAIN_MIN + 40);
    });
    fresh();
    await named("stops the left column where main reaches its minimum", async () => {
      layout.viewport = 1100;
      const el = mount();
      drag(el, "nav", 112, 3000);
      expect(mainUnclamped()).toBeGreaterThanOrEqual(MAIN_MIN);
    });
    fresh();
    await named("holds with both rails pushed, and with the keyboard", async () => {
      const el = mount();
      drag(el, "aside", 1100, -3000);
      drag(el, "nav", 112, 3000);
      expect(mainUnclamped()).toBeGreaterThanOrEqual(MAIN_MIN);
      const divider = el.querySelector('[data-resize="aside"]')!;
      for (let i = 0; i < 100; i++) fireEvent.keyDown(divider, { key: "ArrowLeft" });
      expect(mainUnclamped()).toBeGreaterThanOrEqual(MAIN_MIN);
    });
    fresh();
    await named("re-clamps saved widths that no longer fit", async () => {
      window.localStorage.setItem("addon-column-widths", JSON.stringify({ aside: 4000 }));
      mount();
      expect(mainUnclamped()).toBeGreaterThanOrEqual(MAIN_MIN);
    });
  });
});

describe("right panel rule 4: the minimum counts every space around main", () => {
  it("holds for any spacing, measured on main's border box", async () => {
    for (const spacing of [
    { name: "main's margins", patch: { mainMarginX: 120 } },
    { name: "the shell's padding", patch: { shellPadX: 160 } },
    { name: "a capped column (free margin taken first)", patch: { columnMax: 900 } },
    { name: "no extra spacing at all", patch: { shellPadX: 0, mainMarginX: 0 } },
    ]) await named(spacing.name, async () => {
      fresh();
      Object.assign(layout, spacing.patch);
      const el = mount();
      drag(el, "aside", 1100, -3000);
      expect(mainUnclamped()).toBeGreaterThanOrEqual(MAIN_MIN);
      expect(mainUnclamped()).toBeLessThan(MAIN_MIN + 40);
      drag(el, "nav", 112, 3000);
      expect(mainUnclamped()).toBeGreaterThanOrEqual(MAIN_MIN);
    });
    // The clamp reads getBoundingClientRect (border box: padding + border in,
    // margins out). A content-box or constant estimate would drift from it.
    fresh();
    const el = mount();
    let measured = 0;
    const rect = window.HTMLElement.prototype.getBoundingClientRect;
    stub(window.HTMLElement.prototype, "getBoundingClientRect", {
      value(this: HTMLElement) {
        if (this.matches("[data-column=main]")) measured += 1;
        return rect.call(this);
      },
    });
    drag(el, "aside", 1100, 1000);
    expect(measured).toBeGreaterThan(0);
  });
});
